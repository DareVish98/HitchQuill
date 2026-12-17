import { maxOf } from "./util.js";
import { writeZip } from "./zip-write.js";

/** One cell: text, a number, true/false, empty, a formula, or a date. */
export type SheetCell =
	| string
	| number
	| boolean
	| null
	| undefined
	| { formula: string; value?: string | number | boolean }
	| { date: string };

export type SheetInput = {
	name: string;
	rows: SheetCell[][];
	/** Make row 1 a bold, frozen, filterable header (default true). */
	header?: boolean;
};

export const MAX_SHEET_ROWS = 1_048_576;
export const MAX_SHEET_COLUMNS = 16_384;
const MAX_CELLS = 3_000_000;
const MAX_TEXT = 32_767;

const escapeXml = (text: string): string =>
	text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids these.
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

export function columnName(index: number): string {
	let name = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
	return name;
}

/** Excel's day number (1900 system) for a date such as 2026-07-15 or an ISO time. */
export function excelSerial(text: string): { serial: number; time: boolean } {
	const match =
		/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
			text.trim(),
		);
	if (!match) throw new Error(`"${text}" is not a date like 2026-07-15`);
	const [, y, mo, d, h, mi, s, zone] = match;
	// The calendar and the clock have to be real, whatever the time zone says:
	// 2026-02-31 is not March 3rd, and minute 99 is not an hour and a half.
	if (Number(h ?? 0) > 23 || Number(mi ?? 0) > 59 || Number(s ?? 0) > 59)
		throw new Error(`"${text}" has a time that does not exist`);
	const day = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
	if (
		day.getUTCFullYear() !== Number(y) ||
		day.getUTCMonth() + 1 !== Number(mo) ||
		day.getUTCDate() !== Number(d)
	)
		throw new Error(`"${text}" is not a real date`);
	let ms = Date.UTC(
		Number(y),
		Number(mo) - 1,
		Number(d),
		Number(h ?? 0),
		Number(mi ?? 0),
		Number(s ?? 0),
	);
	if (zone && zone !== "Z") {
		const sign = zone.startsWith("-") ? -1 : 1;
		const digits = zone.slice(1).replace(":", "");
		ms -=
			sign *
			(Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) *
			60_000;
	}
	if (Number.isNaN(ms)) throw new Error(`"${text}" is not a valid date`);
	let serial = ms / 86_400_000 + 25_569;
	// Excel counts a 1900-02-29 that never existed (serial 60), so every day
	// before 1900-03-01 is one less than the plain day count.
	if (serial < 61) serial -= 1;
	// Whole seconds, so 09:30:00 does not come back as 09:29:59.97.
	if (serial < 1)
		throw new Error(`"${text}" is before 1900, which spreadsheets cannot hold`);
	return {
		serial: Math.round(serial * 86_400) / 86_400,
		time: h !== undefined,
	};
}

const oneLine = (text: string) => text.replace(/\s+/g, " ");

const INVALID_SHEET_NAME = /[[\]:*?/\\]/;

function checkSheetNames(sheets: SheetInput[]): void {
	if (!sheets.length) throw new Error("a workbook needs at least one sheet");
	if (sheets.length > 255)
		throw new Error("a workbook holds at most 255 sheets");
	const seen = new Set<string>();
	for (const { name } of sheets) {
		if (!name.trim() || name.length > 31)
			throw new Error(`sheet name "${name}" must be 1 to 31 characters`);
		// Excel refuses control characters in a name, and keeps "History" for itself.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the check.
		if (/[\u0000-\u001f\u007f]/.test(name))
			throw new Error(`sheet name "${oneLine(name)}" has a control character`);
		if (name.trim().toLowerCase() === "history")
			throw new Error(
				`"History" is a name Excel keeps for itself; pick another`,
			);
		if (INVALID_SHEET_NAME.test(name) || /^'|'$/.test(name))
			throw new Error(
				`sheet name "${name}" cannot contain [ ] : * ? / \\ or start or end with '`,
			);
		const key = name.toLowerCase();
		if (seen.has(key)) throw new Error(`two sheets are named "${name}"`);
		seen.add(key);
	}
}

// Style slots in styles.xml.
const STYLE_HEADER = 1;
const STYLE_DATE = 2;
const STYLE_DATETIME = 3;

/** A workbook (.xlsx) from sheets of rows; zero dependencies. */
export function buildXlsx(sheets: SheetInput[]): Buffer {
	checkSheetNames(sheets);
	const strings: string[] = [];
	const stringIndex = new Map<string, number>();
	const shared = (text: string): number => {
		if (text.length > MAX_TEXT)
			throw new Error(
				`a cell holds ${text.length} characters; the limit is ${MAX_TEXT}`,
			);
		let index = stringIndex.get(text);
		if (index === undefined) {
			index = strings.length;
			strings.push(text);
			stringIndex.set(text, index);
		}
		return index;
	};
	let cells = 0;
	const sheetXml = sheets.map((sheet) => {
		if (sheet.rows.length > MAX_SHEET_ROWS)
			throw new Error(
				`sheet "${sheet.name}" has more than ${MAX_SHEET_ROWS} rows`,
			);
		const header = sheet.header !== false && sheet.rows.length > 0;
		const widths: number[] = [];
		const rowsXml: string[] = [];
		let columns = 0;
		sheet.rows.forEach((row, r) => {
			if (row.length > MAX_SHEET_COLUMNS)
				throw new Error(
					`sheet "${sheet.name}" has more than ${MAX_SHEET_COLUMNS} columns`,
				);
			columns = Math.max(columns, row.length);
			const out: string[] = [];
			row.forEach((cell, c) => {
				if (cell === null || cell === undefined || cell === "") return;
				if (++cells > MAX_CELLS)
					throw new Error("this workbook has too many cells");
				const ref = `${columnName(c)}${r + 1}`;
				const headerStyle = header && r === 0 ? ` s="${STYLE_HEADER}"` : "";
				let width = 0;
				if (typeof cell === "string") {
					out.push(
						`<c r="${ref}"${headerStyle} t="s"><v>${shared(cell)}</v></c>`,
					);
					width = maxOf(cell.split("\n").map((line) => line.length));
				} else if (typeof cell === "number") {
					if (!Number.isFinite(cell))
						throw new Error(
							`cell ${ref} of "${sheet.name}" is not a finite number`,
						);
					out.push(`<c r="${ref}"${headerStyle}><v>${cell}</v></c>`);
					width = String(cell).length;
				} else if (typeof cell === "boolean") {
					out.push(
						`<c r="${ref}"${headerStyle} t="b"><v>${cell ? 1 : 0}</v></c>`,
					);
					width = 5;
				} else if ("formula" in cell) {
					const formula = cell.formula.replace(/^=/, "");
					if (!formula.trim())
						throw new Error(`cell ${ref} has an empty formula`);
					const value = cell.value;
					if (typeof value === "number" && !Number.isFinite(value))
						throw new Error(
							`cell ${ref} of "${sheet.name}" has a formula value that is not a finite number`,
						);
					const tail =
						value === undefined
							? ""
							: typeof value === "string"
								? `<v>${escapeXml(value)}</v>`
								: `<v>${typeof value === "boolean" ? (value ? 1 : 0) : value}</v>`;
					const type =
						typeof value === "string"
							? ' t="str"'
							: typeof value === "boolean"
								? ' t="b"'
								: "";
					out.push(
						`<c r="${ref}"${headerStyle}${type}><f>${escapeXml(formula)}</f>${tail}</c>`,
					);
					width = 10;
				} else {
					const { serial, time } = (() => {
						try {
							return excelSerial(cell.date);
						} catch (error) {
							throw new Error(
								`cell ${ref} of "${sheet.name}": ${(error as Error).message}`,
							);
						}
					})();
					out.push(
						`<c r="${ref}" s="${time ? STYLE_DATETIME : STYLE_DATE}"><v>${serial}</v></c>`,
					);
					width = time ? 16 : 10;
				}
				if (r < 200) widths[c] = Math.max(widths[c] ?? 0, width);
			});
			rowsXml.push(`<row r="${r + 1}">${out.join("")}</row>`);
		});
		const cols = widths.length
			? `<cols>${widths
					.map((w, i) =>
						w === undefined
							? ""
							: `<col min="${i + 1}" max="${i + 1}" width="${Math.min(60, Math.max(8, w + 2))}" customWidth="1"/>`,
					)
					.join("")}</cols>`
			: "";
		const view = header
			? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
			: '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
		const filter =
			header && columns > 0
				? `<autoFilter ref="A1:${columnName(columns - 1)}${sheet.rows.length}"/>`
				: "";
		return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${view}<sheetFormatPr defaultRowHeight="15"/>${cols}<sheetData>${rowsXml.join("")}</sheetData>${filter}</worksheet>`;
	});
	const ns = "http://schemas.openxmlformats.org/officeDocument/2006";
	const sharedXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings
		.map((text) => `<si><t xml:space="preserve">${escapeXml(text)}</t></si>`)
		.join("")}</sst>`;
	const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE7EEF8"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
	const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${ns}/relationships"><bookViews><workbookView/></bookViews><sheets>${sheets
		.map(
			(sheet, i) =>
				`<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
		)
		.join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`;
	const sheetCount = sheets.length;
	const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
		.map(
			(_, i) =>
				`<Relationship Id="rId${i + 1}" Type="${ns}/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
		)
		.join(
			"",
		)}<Relationship Id="rId${sheetCount + 1}" Type="${ns}/relationships/styles" Target="styles.xml"/><Relationship Id="rId${sheetCount + 2}" Type="${ns}/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
	const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets
		.map(
			(_, i) =>
				`<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
		)
		.join(
			"",
		)}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`;
	const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
	return writeZip([
		{ name: "[Content_Types].xml", data: contentTypes },
		{ name: "_rels/.rels", data: rootRels },
		{ name: "xl/workbook.xml", data: workbook },
		{ name: "xl/_rels/workbook.xml.rels", data: workbookRels },
		{ name: "xl/styles.xml", data: styles },
		{ name: "xl/sharedStrings.xml", data: sharedXml },
		...sheetXml.map((data, i) => ({
			name: `xl/worksheets/sheet${i + 1}.xml`,
			data,
		})),
	]);
}
