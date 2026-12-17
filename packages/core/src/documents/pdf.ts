import {
	type ContentContext,
	contentRuns,
	IDENTITY,
	type Matrix,
} from "./pdf-content.js";
import { type Font, loadFont } from "./pdf-fonts.js";
import { layoutText } from "./pdf-layout.js";
import { pdfKitAvailable, readWithPdfKit } from "./pdf-mac.js";
import {
	type Document,
	decodeStream,
	dictOf,
	isDict,
	isName,
	isRef,
	listPages,
	type PdfValue,
	parseObjects,
	ReadBudget,
	resolve,
} from "./pdf-parser.js";
import {
	count,
	expandPageRanges,
	parsePageRanges,
	TextBudget,
} from "./render.js";

export { contentText } from "./pdf-content.js";
export { parseToUnicode } from "./pdf-fonts.js";
export { pdfKitAvailable, readWithPdfKit } from "./pdf-mac.js";

const MAX_PAGES = 20_000;

export type PdfPage = { number: number; text: string };

export type PdfExtraction = {
	pageCount: number;
	pages: PdfPage[];
	/** Pages whose text could not be decoded (fonts without a Unicode map). */
	unreadablePages: number;
	/** Pages with no text layer, and what became of them (macOS OCR). */
	ocr?: { read: number[]; skipped: number[]; failed: number[] };
	/** Why only part of the file was read, when a time or size limit was reached. */
	incomplete?: string;
};

export type PdfResult = {
	text: string;
	truncated: boolean;
	notes: string[];
	pageCount: number;
};

/** What one reading of a file shares between pages, forms and fonts. */
type Shared = {
	fonts: Map<number, Font>;
	budget: ReadBudget;
	/** Decoded form streams by object, so a form drawn many times is decoded once. */
	forms: Map<number, string | undefined>;
	/** Form drawings left on the current page (reset for each page). */
	formsLeft: number;
};

/** Form drawings allowed on one page; a form that draws forms that draw forms
 * can otherwise multiply into millions of expansions. */
const FORMS_PER_PAGE = 2_000;

/** What a content stream drawn with these resources can look up. */
function contentContext(
	doc: Document,
	resourcesValue: PdfValue | undefined,
	shared: Shared,
	depth = 0,
	ancestors: ReadonlySet<number> = new Set(),
): ContentContext {
	const resources = dictOf(doc, resourcesValue);
	const fontTable = resources ? dictOf(doc, resources.Font) : undefined;
	const xobjects = resources ? dictOf(doc, resources.XObject) : undefined;
	return {
		exhausted: () => shared.budget.exceeded(),
		fontFor(name) {
			const entry = fontTable?.[name];
			if (entry === undefined) return undefined;
			if (!isRef(entry)) return loadFont(doc, entry);
			let cached = shared.fonts.get(entry.ref);
			if (!cached) {
				cached = loadFont(doc, entry);
				shared.fonts.set(entry.ref, cached);
			}
			return cached;
		},
		form(name) {
			const entry = xobjects?.[name];
			if (!isRef(entry)) return undefined;
			const object = doc.objects.get(entry.ref);
			const dict =
				object && isDict(object.value) ? object.value.dict : undefined;
			const subtype = dict?.Subtype;
			if (!dict || !isName(subtype) || subtype.name !== "Form" || depth > 4)
				return undefined;
			// A form drawn from inside itself would never finish.
			if (ancestors.has(entry.ref)) return undefined;
			if (shared.formsLeft <= 0) return undefined;
			shared.formsLeft--;
			let content = shared.forms.get(entry.ref);
			if (content === undefined && !shared.forms.has(entry.ref)) {
				content = decodeStream(object, doc)?.toString("latin1");
				shared.forms.set(entry.ref, content);
			}
			if (content === undefined) return undefined;
			const matrix = resolve(doc, dict.Matrix);
			return {
				content,
				matrix:
					Array.isArray(matrix) &&
					matrix.length === 6 &&
					matrix.every((n) => typeof n === "number")
						? (matrix as Matrix)
						: IDENTITY,
				// A form without its own resources uses the page's.
				context: contentContext(
					doc,
					dict.Resources ?? resourcesValue,
					shared,
					depth + 1,
					new Set([...ancestors, entry.ref]),
				),
			};
		},
	};
}

/** The matrix that turns a rotated page's text upright. */
function rotationMatrix(rotate: number): Matrix {
	switch (((rotate % 360) + 360) % 360) {
		case 90:
			return [0, -1, 1, 0, 0, 0];
		case 180:
			return [-1, 0, 0, -1, 0, 0];
		case 270:
			return [0, 1, -1, 0, 0, 0];
		default:
			return IDENTITY;
	}
}

/** Best-effort text from a PDF without any outside tool. */
export function extractPdfText(
	bytes: Buffer,
	options: {
		pages?: number[];
		maxChars?: number;
		/** Wall-clock limit for the whole read (default 20 s). */
		timeBudgetMs?: number;
	} = {},
): PdfExtraction {
	const budget = new ReadBudget(options.timeBudgetMs);
	const doc = parseObjects(bytes, budget);
	const pages = listPages(doc);
	const wanted = options.pages ?? pages.map((_, index) => index + 1);
	const result: PdfPage[] = [];
	const shared: Shared = {
		fonts: new Map(),
		budget,
		forms: new Map(),
		formsLeft: FORMS_PER_PAGE,
	};
	// Pages that share their content (the same streams, resources and rotation)
	// are read once: a file listing one huge stream for thousands of pages would
	// otherwise decode and parse it for every one.
	const pageCache = new Map<string, { text: string; lost: boolean }>();
	let unreadablePages = 0;
	let chars = 0;
	let incomplete = doc.incomplete;
	for (const number of wanted) {
		const page = pages[number - 1];
		if (!page) continue;
		if (budget.exceeded()) {
			incomplete = budget.stopped;
			break;
		}
		const rotate =
			Number(resolve(doc, page.rotate ?? page.dict.Rotate) ?? 0) || 0;
		const resources = page.resources ?? page.dict.Resources;
		const key = JSON.stringify([page.dict.Contents, resources, rotate]);
		let read = pageCache.get(key);
		if (!read) {
			shared.formsLeft = FORMS_PER_PAGE;
			const context = contentContext(doc, resources, shared);
			const contents = resolve(doc, page.dict.Contents);
			const parts = Array.isArray(contents)
				? contents
				: contents === undefined
					? []
					: [page.dict.Contents as PdfValue];
			let stream = "";
			for (const part of parts) {
				const data = decodeStream(
					isRef(part) ? doc.objects.get(part.ref) : undefined,
					doc,
				);
				if (data) stream += `${data.toString("latin1")}\n`;
			}
			const { runs, lost } = contentRuns(
				stream,
				context,
				rotationMatrix(rotate),
			);
			read = { text: layoutText(runs), lost };
			if (key.length < 4096) pageCache.set(key, read);
		}
		if (read.lost) unreadablePages++;
		result.push({ number, text: read.text });
		chars += read.text.length;
		if (options.maxChars && chars > options.maxChars * 2) break;
	}
	if (budget.stopped) incomplete = budget.stopped;
	return {
		pageCount: pages.length,
		pages: result,
		unreadablePages,
		...(incomplete ? { incomplete } : {}),
	};
}

/* ---------- the result for a model ---------- */

export function renderPdf(
	extraction: PdfExtraction,
	requested: { outOfRange: number[] } | undefined,
	maxChars: number,
	source: "pdfkit" | "fallback",
): PdfResult {
	const budget = new TextBudget(maxChars);
	const notes: string[] = [];
	if (requested?.outOfRange.length)
		notes.push(
			`The PDF has ${count(extraction.pageCount)} pages; there is no page ${requested.outOfRange.slice(0, 5).join(", ")}.`,
		);
	const empty: number[] = [];
	for (const page of extraction.pages) {
		if (budget.lines.length) budget.add("");
		if (!budget.add(`## Page ${page.number}`)) break;
		if (!page.text.trim()) {
			empty.push(page.number);
			budget.add("(no text)");
			continue;
		}
		for (const line of page.text.split("\n")) if (!budget.add(line)) break;
		if (budget.truncated) break;
	}
	const ocr = extraction.ocr;
	if (ocr?.read.length)
		notes.push(
			`${count(ocr.read.length)} page${ocr.read.length === 1 ? "" : "s"} had no text and ${ocr.read.length === 1 ? "was" : "were"} read by OCR (pages ${ocr.read.slice(0, 10).join(", ")}); the text may contain recognition errors.`,
		);
	if (ocr?.skipped.length)
		notes.push(
			`${count(ocr.skipped.length)} more page${ocr.skipped.length === 1 ? "" : "s"} had no text and ${ocr.skipped.length === 1 ? "was" : "were"} not OCR'd (at most ${count(10)} pages per call); ask for those pages (pages, like ${ocr.skipped[0]}-${Math.min(ocr.skipped[ocr.skipped.length - 1] as number, (ocr.skipped[0] as number) + 9)}).`,
		);
	const missing = empty.filter(
		(page) => !ocr?.read.includes(page) && !ocr?.skipped.includes(page),
	);
	if (extraction.pages.length && missing.length === extraction.pages.length)
		notes.push(
			"No text found: this PDF may be scanned images or use fonts that cannot be read here.",
		);
	else if (missing.length)
		notes.push(
			`Pages ${missing.slice(0, 10).join(", ")} had no readable text.`,
		);
	if (source === "fallback" && extraction.unreadablePages)
		notes.push(
			`${count(extraction.unreadablePages)} page(s) use fonts whose text could not be decoded here, so some text is missing.`,
		);
	if (extraction.incomplete)
		notes.push(
			`Only part of this PDF was read: ${extraction.incomplete}. The file may be damaged or built to be very slow to read.`,
		);
	if (budget.truncated)
		notes.push(
			`The output was cut at ${count(maxChars)} characters; ask for specific pages (pages, like 5-8) to read more.`,
		);
	return {
		text: budget.text,
		truncated: budget.truncated,
		notes,
		pageCount: extraction.pageCount,
	};
}

export async function readPdf(
	path: string,
	bytes: Buffer,
	options: { pages?: string; maxChars: number },
): Promise<PdfResult> {
	if (!bytes.subarray(0, 1024).toString("latin1").includes("%PDF-"))
		throw new Error("this is not a valid PDF file");
	if (pdfKitAvailable()) {
		const read = await readWithPdfKit(path, options.pages, options.maxChars);
		if (read) {
			const ranges = options.pages ? parsePageRanges(options.pages) : undefined;
			const requested = ranges
				? expandPageRanges(ranges, read.pageCount)
				: undefined;
			return renderPdf(read, requested, options.maxChars, "pdfkit");
		}
	}
	// Without PDFKit (or when it fails): read the file ourselves.
	const parsed = extractPdfText(bytes, { maxChars: options.maxChars });
	if (!options.pages)
		return renderPdf(parsed, undefined, options.maxChars, "fallback");
	const requested = expandPageRanges(
		parsePageRanges(options.pages),
		parsed.pageCount,
	);
	const chosen = extractPdfText(bytes, {
		pages: requested.pages,
		maxChars: options.maxChars,
	});
	return renderPdf(chosen, requested, options.maxChars, "fallback");
}
