import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { PdfExtraction, PdfPage } from "./pdf.js";
import { assembleParagraphs, type TextLine } from "./pdf-layout.js";
import { parsePageRanges } from "./render.js";

const run = promisify(execFile);

const OSASCRIPT = "/usr/bin/osascript";

/** At most this many pages are OCR'd per call, and for at most this long. */
export const MAX_OCR_PAGES = 10;
export const OCR_BUDGET_MS = 60_000;
const OCR_DPI = 200;
const OCR_MAX_PIXELS = 4000;

/** Reads the text with Apple's PDFKit, and OCRs pages that have none with
 * Apple's Vision framework. The path, pages and limits arrive as arguments,
 * never as part of the script. */
const JXA_SCRIPT = `
function ocrPage(page, dpi, maxPixels) {
	var box = page.boundsForBox(0);
	var width = Number(box.size.width);
	var height = Number(box.size.height);
	if (!(width > 0) || !(height > 0)) return undefined;
	var scale = dpi / 72;
	scale = Math.min(scale, maxPixels / Math.max(width, height));
	var size = $.NSMakeSize(width * scale, height * scale);
	var image = page.thumbnailOfSizeForBox(size, 0);
	if (!image || image.isNil()) return undefined;
	var rep = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
	if (!rep || rep.isNil()) return undefined;
	var handler = $.VNImageRequestHandler.alloc.initWithCGImageOptions(rep.CGImage, $.NSDictionary.dictionary);
	var request = $.VNRecognizeTextRequest.alloc.init;
	request.recognitionLevel = 0;
	request.usesLanguageCorrection = true;
	try { request.automaticallyDetectsLanguage = true; } catch (e) {}
	var error = Ref();
	if (!handler.performRequestsError($([request]), error)) return undefined;
	var results = request.results;
	var found = [];
	for (var i = 0; i < Number(results.count); i++) {
		var observation = results.objectAtIndex(i);
		var top = observation.topCandidates(1);
		if (Number(top.count) === 0) continue;
		var bounds = observation.boundingBox;
		found.push({
			text: ObjC.unwrap(top.objectAtIndex(0).string),
			x: Number(bounds.origin.x) * width,
			y: Number(bounds.origin.y) * height,
			w: Number(bounds.size.width) * width,
			h: Number(bounds.size.height) * height,
		});
	}
	return found;
}

function run(argv) {
	ObjC.import("PDFKit");
	var path = argv[0];
	var ranges = JSON.parse(argv[1]);
	var maxChars = Number(argv[2]);
	var maxOcr = Number(argv[3]);
	var budget = Number(argv[4]);
	var dpi = Number(argv[5]);
	var maxPixels = Number(argv[6]);
	var started = Date.now();
	var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(path));
	if (!doc || doc.isNil()) return JSON.stringify({ unreadable: true });
	if (doc.isLocked) return JSON.stringify({ locked: true });
	var total = Number(doc.pageCount);
	var numbers = [];
	if (ranges.length === 0) ranges = [[1, null]];
	for (var r = 0; r < ranges.length; r++) {
		var from = ranges[r][0];
		var to = ranges[r][1] === null ? total : Math.min(ranges[r][1], total);
		for (var n = from; n <= to; n++) numbers.push(n);
	}
	var pages = [];
	var ocr = { read: [], skipped: [], failed: [] };
	var haveVision = true;
	try { ObjC.import("AppKit"); ObjC.import("Vision"); } catch (e) { haveVision = false; }
	var chars = 0;
	for (var i = 0; i < numbers.length; i++) {
		var page = doc.pageAtIndex(numbers[i] - 1);
		var text = ObjC.unwrap(page.string) || "";
		var entry = { number: numbers[i], text: text };
		if (text.trim() === "") {
			if (!haveVision) {
				// nothing to do: the page stays empty
			} else if (ocr.read.length + ocr.failed.length >= maxOcr || Date.now() - started > budget) {
				ocr.skipped.push(numbers[i]);
			} else {
				var found;
				try { found = ocrPage(page, dpi, maxPixels); } catch (e) { found = undefined; }
				if (found === undefined) ocr.failed.push(numbers[i]);
				else { ocr.read.push(numbers[i]); entry.ocr = found; }
			}
		}
		pages.push(entry);
		chars += text.length;
		if (chars > maxChars * 2) break;
	}
	return JSON.stringify({ pageCount: total, pages: pages, ocr: ocr });
}`;

export function pdfKitAvailable(): boolean {
	return process.platform === "darwin" && existsSync(OSASCRIPT);
}

type Observation = { text: string; x: number; y: number; w: number; h: number };

type PdfKitReply = {
	unreadable?: boolean;
	locked?: boolean;
	pageCount?: number;
	pages?: (PdfPage & { ocr?: Observation[] })[];
	ocr?: { read: number[]; skipped: number[]; failed: number[] };
};

/** OCR observations (PDF points, origin bottom-left) as reading-order text. */
export function observationsText(found: Observation[]): string {
	const lines: TextLine[] = found
		.filter((item) => item.text.trim())
		.map((item) => ({
			text: item.text.trim(),
			x: item.x,
			xEnd: item.x + item.w,
			y: item.y,
			size: item.h,
		}));
	// Vision splits one visual line into several observations: join those
	// that share a baseline band, then sort top to bottom.
	lines.sort((a, b) => b.y - a.y || a.x - b.x);
	const rows: TextLine[][] = [];
	for (const line of lines) {
		const row = rows.find(
			(candidate) =>
				Math.abs((candidate[0] as TextLine).y - line.y) <
				0.4 * Math.max((candidate[0] as TextLine).size, line.size),
		);
		if (row) row.push(line);
		else rows.push([line]);
	}
	const merged: TextLine[] = rows.map((row) => {
		row.sort((a, b) => a.x - b.x);
		const first = row[0] as TextLine;
		return {
			text: row.map((part) => part.text).join("\t"),
			x: first.x,
			xEnd: Math.max(...row.map((part) => part.xEnd)),
			y: Math.max(...row.map((part) => part.y)),
			size: Math.max(...row.map((part) => part.size)),
		};
	});
	merged.sort((a, b) => b.y - a.y);
	return assembleParagraphs(merged);
}

/** The pages' text from PDFKit (with OCR for pages that have none), or
 * undefined when PDFKit could not read the file. */
export async function readWithPdfKit(
	path: string,
	pages: string | undefined,
	maxChars: number,
): Promise<PdfExtraction | undefined> {
	const ranges = pages ? parsePageRanges(pages) : [];
	let stdout: string;
	try {
		({ stdout } = await run(
			OSASCRIPT,
			[
				"-l",
				"JavaScript",
				"-e",
				JXA_SCRIPT,
				path,
				JSON.stringify(ranges.map(([from, to]) => [from, to ?? null])),
				String(maxChars),
				String(MAX_OCR_PAGES),
				String(OCR_BUDGET_MS - 5_000),
				String(OCR_DPI),
				String(OCR_MAX_PIXELS),
			],
			{ timeout: OCR_BUDGET_MS + 20_000, maxBuffer: 64 * 1024 * 1024 },
		));
	} catch {
		return undefined;
	}
	let reply: PdfKitReply;
	try {
		reply = JSON.parse(stdout.trim()) as PdfKitReply;
	} catch {
		return undefined;
	}
	if (reply.locked) throw new Error("this file is password protected");
	if (reply.unreadable || typeof reply.pageCount !== "number" || !reply.pages)
		return undefined;
	const out: PdfPage[] = reply.pages.map((page) => ({
		number: page.number,
		text: page.ocr ? observationsText(page.ocr) : page.text,
	}));
	const result: PdfExtraction = {
		pageCount: reply.pageCount,
		pages: out,
		unreadablePages: 0,
	};
	if (reply.ocr) result.ocr = reply.ocr;
	return result;
}
