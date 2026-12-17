import { count, oneLine, TextBudget } from "./render.js";
import { elements, find, sideTree, textOf, tokenize } from "./xml.js";
import type { ZipArchive } from "./zip.js";

export type XlsxOptions = { sheet?: string; range?: string; maxChars: number };

export type XlsxResult = {
	text: string;
	truncated: boolean;
	notes: string[];
	sheets: Array<{ name: string; dimension?: string; rows: number }>;
};

const CELL_LIMIT = 500;
const FORMULA_LIMIT = 80;

/* ---------- A1 references ---------- */

/** "AB" as 28 (1-based), or 0 when it is not a column. */
export function columnNumber(letters: string): number {
	let value = 0;
	for (const char of letters.toUpperCase()) {
		const digit = char.charCodeAt(0) - 64;
		if (digit < 1 || digit > 26) return 0;
		value = value * 26 + digit;
	}
	return value;
}

export function columnLetters(number: number): string {
	let letters = "";
	let rest = number;
	while (rest > 0) {
		const digit = (rest - 1) % 26;
		letters = String.fromCharCode(65 + digit) + letters;
		rest = Math.floor((rest - 1) / 26);
	}
	return letters;
}

type Reference = { column: number; row: number };

function parseReference(text: string): Reference | undefined {
	const match = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(text.trim());
	if (!match?.[1] || !match[2]) return undefined;
	const column = columnNumber(match[1]);
	const row = Number(match[2]);
	return column > 0 && column <= 16384 && row >= 1
		? { column, row }
		: undefined;
}

export type CellRange = {
	minColumn: number;
	minRow: number;
	maxColumn: number;
	maxRow: number;
};

/** "B2:F40" (or a single cell "B2") as a normalised range. */
export function parseRange(spec: string): CellRange {
	const [first = "", second, extra] = spec.split(":");
	const a = parseReference(first);
	const b = second === undefined ? a : parseReference(second);
	if (!a || !b || extra !== undefined)
		throw new Error(`"${spec}" is not a range; use something like B2:F40`);
	return {
		minColumn: Math.min(a.column, b.column),
		minRow: Math.min(a.row, b.row),
		maxColumn: Math.max(a.column, b.column),
		maxRow: Math.max(a.row, b.row),
	};
}

const inRange = (range: CellRange | undefined, column: number, row: number) =>
	!range ||
	(column >= range.minColumn &&
		column <= range.maxColumn &&
		row >= range.minRow &&
		row <= range.maxRow);

/* ---------- package parts ---------- */

/** A part's path from a relationship target, relative to the part naming it. */
export function resolvePart(from: string, target: string): string {
	const parts = target.startsWith("/")
		? target.slice(1).split("/")
		: [...from.split("/").slice(0, -1), ...target.split("/")];
	const out: string[] = [];
	for (const part of parts) {
		if (part === "..") out.pop();
		else if (part && part !== ".") out.push(part);
	}
	return out.join("/");
}

/** Relationship id → target (and type) from a .rels part. */
export function readRelationships(
	zip: ZipArchive,
	relsPath: string,
): Map<string, { target: string; type: string }> {
	const map = new Map<string, { target: string; type: string }>();
	const xml = zip.text(relsPath);
	if (!xml) return map;
	tokenize(xml, {
		open(name, attributes) {
			if (name === "Relationship" && attributes.Id && attributes.Target)
				map.set(attributes.Id, {
					target: attributes.Target,
					type: attributes.Type ?? "",
				});
		},
	});
	return map;
}

function readSharedStrings(xml: string | undefined): string[] {
	const strings: string[] = [];
	if (!xml) return strings;
	let current: string | undefined;
	let inText = false;
	let phonetic = false;
	tokenize(xml, {
		open(name) {
			if (name === "si") current = "";
			else if (name === "rPh") phonetic = true;
			else if (name === "t" && current !== undefined && !phonetic)
				inText = true;
		},
		close(name) {
			if (name === "si") {
				strings.push(current ?? "");
				current = undefined;
			} else if (name === "rPh") phonetic = false;
			else if (name === "t") inText = false;
		},
		text(text) {
			if (inText && current !== undefined) current += text;
		},
	});
	return strings;
}

/* ---------- dates ---------- */

type DateFormat = { date: boolean; time: boolean; elapsed: boolean };

/** What kind of value a number format shows, looking only at its tokens. */
export function analyseFormat(code: string): DateFormat | undefined {
	// A real format code is a few dozen characters; the bracket pattern below
	// rescans from every unmatched "[", so a long one is not worth reading.
	if (code.length > 256) return undefined;
	let stripped = code.replace(/"[^"]*"/g, "").replace(/\\./g, "");
	stripped = stripped.replace(/[_*]./g, "");
	const elapsed = /\[(h+|m+|s+)\]/i.test(stripped);
	stripped = stripped.replace(/\[[^\]]*\]/g, elapsed ? "h" : "");
	const lower = stripped.toLowerCase().replace(/general|standard/g, "");
	const date = /[yd]/.test(lower) || (/m/.test(lower) && !/[hs]/.test(lower));
	const time = /[hs]/.test(lower);
	return date || time ? { date, time, elapsed } : undefined;
}

const BUILTIN_DATE_IDS = new Set([
	14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
	45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

const BUILTIN_TIME_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);
const BUILTIN_DATE_ONLY = new Set([
	14, 15, 16, 17, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54,
	55, 56, 57, 58,
]);

function builtinFormat(id: number): DateFormat | undefined {
	if (!BUILTIN_DATE_IDS.has(id)) return undefined;
	if (id === 22) return { date: true, time: true, elapsed: false };
	if (BUILTIN_DATE_ONLY.has(id))
		return { date: true, time: false, elapsed: false };
	return { date: false, time: BUILTIN_TIME_IDS.has(id), elapsed: id === 46 };
}

/** Per cell-format index (the `s` attribute), the date format it shows. */
function readDateStyles(
	xml: string | undefined,
): Array<DateFormat | undefined> {
	const styles: Array<DateFormat | undefined> = [];
	if (!xml) return styles;
	const custom = new Map<number, string>();
	const analysed = new Map<string, DateFormat | undefined>();
	const analyse = (code: string) => {
		if (!analysed.has(code)) analysed.set(code, analyseFormat(code));
		return analysed.get(code);
	};
	let inCellXfs = false;
	tokenize(xml, {
		open(name, attributes) {
			if (name === "numFmt" && attributes.numFmtId)
				custom.set(Number(attributes.numFmtId), attributes.formatCode ?? "");
			else if (name === "cellXfs") inCellXfs = true;
			else if (name === "xf" && inCellXfs) {
				const id = Number(attributes.numFmtId ?? 0);
				const code = custom.get(id);
				styles.push(code === undefined ? builtinFormat(id) : analyse(code));
			}
		},
		close(name) {
			if (name === "cellXfs") inCellXfs = false;
		},
	});
	return styles;
}

const pad = (value: number) => String(value).padStart(2, "0");

/** An Excel serial number as the date and/or time its format shows. */
export function formatSerial(
	serial: number,
	format: DateFormat,
	date1904: boolean,
): string {
	if (!Number.isFinite(serial) || serial < 0) return String(serial);
	// Beyond 9999-12-31 it is not a date (a long ID or phone number in a
	// date-styled column): show the number rather than failing the sheet.
	if (serial > 2_958_465) return String(serial);
	let days = Math.floor(serial);
	let milliseconds = Math.round((serial - days) * 86_400_000);
	if (milliseconds >= 86_400_000) {
		milliseconds = 0;
		days += 1;
	}
	const seconds = Math.floor(milliseconds / 1000);
	const clock = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
	if (!format.date && format.time) {
		if (!format.elapsed) return clock;
		const hours = Math.floor(serial * 24 + 1e-9);
		return `${hours}:${clock.slice(3)}`;
	}
	// Excel counts a 1900-02-29 that never existed, so serials before March
	// 1900 are one day off the calendar.
	const epoch = date1904
		? Date.UTC(1904, 0, 1)
		: days < 60
			? Date.UTC(1899, 11, 31)
			: Date.UTC(1899, 11, 30);
	if (!date1904 && days === 60) return "1900-02-29";
	const day = new Date(epoch + days * 86_400_000).toISOString().slice(0, 10);
	return format.time ? `${day}T${clock}` : day;
}

/** A number without floating-point noise (0.30000000000000004 → 0.3). */
export function formatNumber(text: string): string {
	const value = Number(text);
	if (!Number.isFinite(value)) return text;
	if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
	return String(Number.parseFloat(value.toPrecision(15)));
}

/* ---------- one worksheet ---------- */

type SheetData = {
	declaredDimension?: string;
	cells: Map<number, Map<number, string>>;
	rowCount: number;
	minColumn: number;
	maxColumn: number;
	minRow: number;
	maxRow: number;
	merged: number;
	/** The stored cells reach the character budget; later cells are only counted. */
	storeFull: boolean;
};

type SheetContext = {
	shared: string[];
	dateStyles: Array<DateFormat | undefined>;
	date1904: boolean;
	range?: CellRange;
	storeBudget: number;
};

/** Reads one sheet's cells, keeping only what may be shown (a stream, so a
 * huge sheet never becomes a huge object). */
function readSheet(xml: string, context: SheetContext): SheetData {
	const data: SheetData = {
		cells: new Map(),
		rowCount: 0,
		minColumn: Number.POSITIVE_INFINITY,
		maxColumn: 0,
		minRow: Number.POSITIVE_INFINITY,
		maxRow: 0,
		merged: 0,
		storeFull: false,
	};
	let stored = 0;
	let row = 0;
	let lastColumn = 0;
	let lastCountedRow = -1;
	let cell:
		| { column: number; row: number; type: string; style: number }
		| undefined;
	let value = "";
	let formula = "";
	let inline = "";
	let target: "v" | "f" | "t" | undefined;
	let phonetic = false;
	let inInline = false;

	const record = (column: number, rowNumber: number, text: string) => {
		data.minColumn = Math.min(data.minColumn, column);
		data.maxColumn = Math.max(data.maxColumn, column);
		data.minRow = Math.min(data.minRow, rowNumber);
		data.maxRow = Math.max(data.maxRow, rowNumber);
		if (rowNumber !== lastCountedRow) {
			data.rowCount++;
			lastCountedRow = rowNumber;
		}
		if (!inRange(context.range, column, rowNumber)) return;
		if (stored >= context.storeBudget) {
			data.storeFull = true;
			return;
		}
		let cells = data.cells.get(rowNumber);
		if (!cells) {
			cells = new Map();
			data.cells.set(rowNumber, cells);
		}
		cells.set(column, text);
		stored += text.length + 4;
	};

	tokenize(xml, {
		open(name, attributes) {
			switch (name) {
				case "dimension":
					data.declaredDimension = attributes.ref;
					break;
				case "mergeCell":
					data.merged++;
					break;
				case "row":
					row = Number(attributes.r) || row + 1;
					lastColumn = 0;
					break;
				case "c": {
					const reference = attributes.r
						? parseReference(attributes.r)
						: undefined;
					cell = {
						column: reference?.column ?? lastColumn + 1,
						row: reference?.row ?? row,
						type: attributes.t ?? "n",
						style: Number(attributes.s ?? 0),
					};
					lastColumn = cell.column;
					value = "";
					formula = "";
					inline = "";
					break;
				}
				case "v":
					target = "v";
					break;
				case "f":
					target = "f";
					break;
				case "is":
					inInline = true;
					break;
				case "rPh":
					phonetic = true;
					break;
				case "t":
					if (inInline && !phonetic) target = "t";
					break;
				default:
			}
		},
		close(name) {
			if (name === "v" || name === "f" || name === "t") target = undefined;
			else if (name === "is") inInline = false;
			else if (name === "rPh") phonetic = false;
			else if (name === "c" && cell) {
				const shown = cellText(cell.type, cell.style, value, inline, context);
				const text = formula.trim()
					? `=${oneLine(formula.trim(), FORMULA_LIMIT)}${shown ? ` → ${shown}` : ""}`
					: shown;
				const finished = cell;
				cell = undefined;
				if (text !== "") record(finished.column, finished.row, text);
			}
		},
		text(text) {
			if (target === "v") value += text;
			else if (target === "f") formula += text;
			else if (target === "t") inline += text;
		},
	});
	return data;
}

/** A cell's text from its type, raw value and number format. */
function cellText(
	type: string,
	style: number,
	value: string,
	inline: string,
	context: SheetContext,
): string {
	switch (type) {
		case "s":
			return context.shared[Number(value)] ?? "";
		case "inlineStr":
			return inline || value;
		case "b":
			return value === "1" ? "TRUE" : value === "0" ? "FALSE" : value;
		case "str":
		case "e":
		case "d":
			return value;
		default: {
			if (value.trim() === "") return "";
			const format = context.dateStyles[style];
			const number = Number(value);
			return format && Number.isFinite(number)
				? formatSerial(number, format, context.date1904)
				: formatNumber(value);
		}
	}
}

/* ---------- comments ---------- */

function readComments(zip: ZipArchive, sheetPath: string): string[] {
	const folder = sheetPath.split("/").slice(0, -1).join("/");
	const file = sheetPath.split("/").at(-1) ?? "";
	const relationships = readRelationships(zip, `${folder}/_rels/${file}.rels`);
	const lines: string[] = [];
	for (const { target, type } of relationships.values()) {
		if (!type.endsWith("/comments")) continue;
		const xml = zip.text(resolvePart(sheetPath, target));
		if (!xml) continue;
		const root = sideTree(xml);
		if (!root) continue;
		const authors = elements(find(root, "authors") ?? root, "author").map(
			textOf,
		);
		for (const comment of elements(
			find(root, "commentList") ?? root,
			"comment",
		)) {
			const author = authors[Number(comment.attributes.authorId ?? -1)];
			const text = oneLine(
				textOf(find(comment, "text") ?? comment).trim(),
				300,
			);
			if (text)
				lines.push(
					`- ${comment.attributes.ref ?? "?"}${author ? ` (${author})` : ""}: ${text}`,
				);
		}
	}
	return lines;
}

/* ---------- the workbook ---------- */

type SheetInfo = { name: string; path: string; hidden: boolean };

function readWorkbook(zip: ZipArchive): {
	sheets: SheetInfo[];
	date1904: boolean;
} {
	const xml = zip.text("xl/workbook.xml");
	if (!xml)
		throw new Error(
			"this does not look like a spreadsheet (no workbook found)",
		);
	const relationships = readRelationships(zip, "xl/_rels/workbook.xml.rels");
	const sheets: SheetInfo[] = [];
	let date1904 = false;
	tokenize(xml, {
		open(name, attributes) {
			if (name === "workbookPr")
				date1904 =
					attributes.date1904 === "1" || attributes.date1904 === "true";
			else if (name === "sheet" && attributes.name) {
				const target = relationships.get(attributes.id ?? "")?.target;
				if (target)
					sheets.push({
						name: attributes.name,
						path: resolvePart("xl/workbook.xml", target),
						hidden:
							attributes.state === "hidden" ||
							attributes.state === "veryHidden",
					});
			}
		},
	});
	return { sheets, date1904 };
}

/** Which sheets to read: the one asked for, else every visible sheet (or just
 * the first when a range is given without a sheet). */
function chooseSheets(sheets: SheetInfo[], options: XlsxOptions): SheetInfo[] {
	const asked = options.sheet?.trim();
	if (asked) {
		const byName = sheets.find(
			(s) => s.name.toLowerCase() === asked.toLowerCase(),
		);
		const byNumber = /^\d+$/.test(asked)
			? sheets[Number(asked) - 1]
			: undefined;
		const found = byName ?? byNumber;
		if (!found)
			throw new Error(
				`there is no sheet "${asked}"; the sheets are ${sheets.map((s) => s.name).join(", ")}`,
			);
		return [found];
	}
	const visible = sheets.filter((sheet) => !sheet.hidden);
	const usable = visible.length ? visible : sheets;
	return options.range ? usable.slice(0, 1) : usable;
}

function renderSheet(
	info: SheetInfo,
	data: SheetData,
	range: CellRange | undefined,
	budget: TextBudget,
	notes: string[],
): { dimension: string } {
	const dimension =
		data.rowCount === 0
			? "empty"
			: (data.declaredDimension ??
				`${columnLetters(data.minColumn)}${data.minRow}:${columnLetters(data.maxColumn)}${data.maxRow}`);
	const rowNumbers = [...data.cells.keys()].sort((a, b) => a - b);
	const columns = [
		...new Set(
			rowNumbers.flatMap((row) => [...(data.cells.get(row)?.keys() ?? [])]),
		),
	].sort((a, b) => a - b);
	const shownRange = range
		? ` — showing ${columnLetters(range.minColumn)}${range.minRow}:${columnLetters(range.maxColumn)}${range.maxRow}`
		: "";
	budget.add(
		`## Sheet: ${info.name} (${dimension}, ${count(data.rowCount)} rows)${shownRange}`,
	);
	if (!rowNumbers.length) {
		budget.add(range ? "(nothing in that range)" : "(empty)");
		return { dimension };
	}
	const width = String(rowNumbers.at(-1)).length;
	budget.add(
		`${"row".padStart(width)} | ${columns.map(columnLetters).join(" | ")}`,
	);
	let shown = 0;
	let lastRow = 0;
	for (const row of rowNumbers) {
		const cells = data.cells.get(row);
		const values = columns.map((column) =>
			oneLine(cells?.get(column) ?? "", CELL_LIMIT),
		);
		while (values.length && values.at(-1) === "") values.pop();
		const line = `${String(row).padStart(width)} | ${values.join(" | ")}`;
		if (!budget.add(line)) {
			// Never show a sheet header with no rows under it.
			if (shown === 0) {
				budget.addClipped(line);
				shown = 1;
				lastRow = row;
			}
			break;
		}
		shown++;
		lastRow = row;
	}
	const remaining = range
		? rowNumbers.length - shown
		: Math.max(0, data.rowCount - shown);
	if (remaining > 0 || data.storeFull) {
		const next = `${columnLetters(data.minColumn)}${lastRow + 1}:${columnLetters(data.maxColumn)}${lastRow + 100}`;
		notes.push(
			`Sheet '${info.name}' has ${count(Math.max(remaining, 1))} more rows${data.storeFull && range ? " or more" : ""}; ask for a range such as ${next}.`,
		);
	}
	if (data.merged > 0)
		notes.push(
			`Sheet '${info.name}' has ${count(data.merged)} merged cell ranges; a merged value appears only in its top-left cell.`,
		);
	return { dimension };
}

export function readXlsx(zip: ZipArchive, options: XlsxOptions): XlsxResult {
	const { sheets, date1904 } = readWorkbook(zip);
	if (!sheets.length) throw new Error("this spreadsheet has no sheets");
	const range = options.range ? parseRange(options.range) : undefined;
	const chosen = chooseSheets(sheets, options);
	const context: SheetContext = {
		shared: readSharedStrings(zip.text("xl/sharedStrings.xml")),
		dateStyles: readDateStyles(zip.text("xl/styles.xml")),
		date1904,
		range,
		storeBudget: Math.max(options.maxChars * 2, 20_000),
	};
	const budget = new TextBudget(options.maxChars);
	const notes: string[] = [];
	const summaries: XlsxResult["sheets"] = [];
	for (const info of chosen) {
		const xml = zip.text(info.path);
		if (xml === undefined) {
			notes.push(`Sheet '${info.name}' could not be found in the file.`);
			continue;
		}
		const data = readSheet(xml, context);
		if (budget.lines.length) budget.add("");
		const { dimension } = renderSheet(info, data, range, budget, notes);
		summaries.push({ name: info.name, dimension, rows: data.rowCount });
		const comments = readComments(zip, info.path);
		if (comments.length && !budget.truncated) {
			budget.add("Comments:");
			for (const line of comments) if (!budget.add(line)) break;
		}
		if (budget.truncated) break;
	}
	const others = sheets.filter((sheet) => !chosen.includes(sheet));
	if (others.length)
		notes.push(
			`Other sheets in this workbook: ${others.map((s) => (s.hidden ? `${s.name} (hidden)` : s.name)).join(", ")}. Ask for one with sheet.`,
		);
	if (budget.truncated)
		notes.push(
			`The output was cut at ${count(options.maxChars)} characters; ask for one sheet (sheet) or a range (range, like A1:F60) to read more.`,
		);
	return {
		text: budget.text,
		truncated: budget.truncated,
		notes,
		sheets: summaries,
	};
}
