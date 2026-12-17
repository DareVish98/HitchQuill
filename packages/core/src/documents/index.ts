import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { readDocx } from "./docx.js";
import { readPdf } from "./pdf.js";
import { readPptx } from "./pptx.js";
import { readXlsx } from "./xlsx.js";
import { looksEncryptedOffice, ZipArchive } from "./zip.js";

export { buildDocx, type DocxBlock } from "./docx-write.js";
export {
	type FolderFile,
	type FolderOptions,
	type FolderSummary,
	readFolder,
} from "./folder.js";
export { extractPdfText } from "./pdf.js";
export {
	buildXlsx,
	type SheetCell,
	type SheetInput,
} from "./xlsx-write.js";
export { DEFAULT_ZIP_LIMITS, ZipArchive, type ZipLimits } from "./zip.js";

export type DocumentKind = "xlsx" | "docx" | "pptx" | "pdf";

export type ReadDocumentOptions = {
	/** Spreadsheets: a sheet name, or its number (1 is the first sheet). */
	sheet?: string;
	/** Spreadsheets: an A1 range such as B2:F40. */
	range?: string;
	/** PDFs and slide decks: pages such as "1-3,7". */
	pages?: string;
	/** The most text to return (default 40,000). */
	maxChars?: number;
};

export type DocumentContent = {
	kind: DocumentKind;
	/** What to show a model: compact, readable, bounded by maxChars. */
	text: string;
	truncated: boolean;
	/** Plain-language caveats ("Sheet 'Radar' has 1,204 more rows; ..."). */
	notes: string[];
	sheets?: Array<{ name: string; dimension?: string; rows: number }>;
	pageCount?: number;
};

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 40_000;

const KINDS: Record<string, DocumentKind> = {
	".xlsx": "xlsx",
	".xlsm": "xlsx",
	".docx": "docx",
	".pptx": "pptx",
	".pdf": "pdf",
};

/** The kind of document a file name says it is, if one we can read. */
export function documentKind(path: string): DocumentKind | undefined {
	return KINDS[extname(path).toLowerCase()];
}

/** Opens an Office file, saying why when it cannot be read. */
function openOffice(bytes: Buffer, kind: DocumentKind): ZipArchive {
	if (looksEncryptedOffice(bytes))
		throw new Error(
			"this file is password protected (or is in an older Office format that cannot be read)",
		);
	if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b)
		throw new Error(`this is not a valid .${kind} file (it may be corrupt)`);
	try {
		return new ZipArchive(bytes);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (/password/.test(message)) throw error;
		if (
			message === "not a zip file" ||
			message.includes("directory is damaged")
		)
			throw new Error(`this is not a valid .${kind} file (it may be corrupt)`);
		throw error;
	}
}

/**
 * Reads a spreadsheet (.xlsx/.xlsm), Word document (.docx), slide deck
 * (.pptx) or PDF as text a model can use. Never writes anything; files over
 * 50 MB are refused.
 */
export async function readDocument(
	path: string,
	options: ReadDocumentOptions = {},
): Promise<DocumentContent> {
	const kind = documentKind(path);
	if (!kind)
		throw new Error(
			"that file type cannot be read here; spreadsheets (.xlsx, .xlsm), Word documents (.docx), slide decks (.pptx) and PDFs are supported",
		);
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`file not found: ${path}`);
		throw error;
	}
	if (!info.isFile()) throw new Error(`${path} is not a file`);
	if (info.size > MAX_FILE_BYTES)
		throw new Error(
			`this file is too large to read (${Math.round(info.size / 1024 / 1024)} MB; the limit is 50 MB)`,
		);
	const bytes = await readFile(path);
	const maxChars = Math.min(
		Math.max(options.maxChars ?? DEFAULT_MAX_CHARS, 500),
		200_000,
	);
	if (kind === "pdf") {
		const pdf = await readPdf(path, bytes, { pages: options.pages, maxChars });
		return {
			kind,
			text: pdf.text,
			truncated: pdf.truncated,
			notes: pdf.notes,
			pageCount: pdf.pageCount,
		};
	}
	const zip = openOffice(bytes, kind);
	if (kind === "xlsx") {
		const sheet = readXlsx(zip, {
			sheet: options.sheet,
			range: options.range,
			maxChars,
		});
		return { kind, ...sheet };
	}
	if (kind === "docx") return { kind, ...readDocx(zip, { maxChars }) };
	return { kind, ...readPptx(zip, { pages: options.pages, maxChars }) };
}
