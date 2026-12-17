import { extname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DOMParser, type Node } from "@xmldom/xmldom";
import JSZip from "jszip";

export type DocumentKind = "pdf" | "docx";

export function documentKind(path: string): DocumentKind | undefined {
	const extension = extname(path).toLowerCase();
	if (extension === ".pdf") return "pdf";
	if (extension === ".docx") return "docx";
	return undefined;
}

export interface ExtractedDocument {
	unit: "pages" | "sections";
	units: Array<{ number: number; title?: string; text: string }>;
}

/** Full extraction: every PDF page, or every DOCX section (split at heading
 * paragraphs, or every 40 paragraphs when the document has no headings). */
export async function extractDocumentUnits(
	bytes: Uint8Array,
	kind: DocumentKind,
): Promise<ExtractedDocument> {
	const extracted =
		kind === "pdf"
			? await extractPdfPages(bytes)
			: await extractDocxSections(bytes);
	if (!extracted.units.some((unit) => unit.text.trim()))
		throw new Error(
			kind === "pdf"
				? "PDF has no extractable text; scanned pages need OCR"
				: "DOCX has no extractable text",
		);
	return extracted;
}

export async function extractDocumentText(
	bytes: Uint8Array,
	kind: DocumentKind,
	maxCharacters: number,
): Promise<{ text: string; truncated: boolean }> {
	const extracted =
		kind === "pdf"
			? await extractPdfText(bytes, maxCharacters)
			: await extractDocxText(bytes, maxCharacters);
	if (!extracted.text.trim())
		throw new Error(
			kind === "pdf"
				? "PDF has no extractable text; scanned pages need OCR"
				: "DOCX has no extractable text",
		);
	return extracted;
}

async function extractPdfText(
	bytes: Uint8Array,
	maxCharacters: number,
): Promise<{ text: string; truncated: boolean }> {
	const { getDocument, GlobalWorkerOptions } = (await import(
		pathToFileURL(join(__dirname, "pdf.mjs")).href
	)) as typeof import("pdfjs-dist/legacy/build/pdf.mjs");
	GlobalWorkerOptions.workerSrc = pathToFileURL(
		join(__dirname, "pdf.worker.mjs"),
	).href;
	const task = getDocument({
		data: new Uint8Array(bytes),
		useSystemFonts: false,
		useWorkerFetch: false,
		standardFontDataUrl: `${join(__dirname, "standard_fonts")}${sep}`,
	});
	try {
		const pdf = await task.promise;
		let text = "";
		for (let number = 1; number <= pdf.numPages; number++) {
			const page = await pdf.getPage(number);
			const content = await page.getTextContent();
			const pageText = content.items
				.map((item) => {
					if (!("str" in item)) return "";
					return `${item.str}${item.hasEOL ? "\n" : " "}`;
				})
				.join("")
				.trim();
			if (pageText)
				text += `${text ? "\n\n" : ""}[Page ${number}]\n${pageText}`;
			if (text.length > maxCharacters)
				return { text: text.slice(0, maxCharacters), truncated: true };
		}
		return { text, truncated: false };
	} finally {
		await task.destroy();
	}
}

async function extractPdfPages(bytes: Uint8Array): Promise<ExtractedDocument> {
	const { getDocument, GlobalWorkerOptions } = (await import(
		pathToFileURL(join(__dirname, "pdf.mjs")).href
	)) as typeof import("pdfjs-dist/legacy/build/pdf.mjs");
	GlobalWorkerOptions.workerSrc = pathToFileURL(
		join(__dirname, "pdf.worker.mjs"),
	).href;
	const task = getDocument({
		data: new Uint8Array(bytes),
		useSystemFonts: false,
		useWorkerFetch: false,
		standardFontDataUrl: `${join(__dirname, "standard_fonts")}${sep}`,
	});
	try {
		const pdf = await task.promise;
		const units: ExtractedDocument["units"] = [];
		for (let number = 1; number <= pdf.numPages; number++) {
			const page = await pdf.getPage(number);
			const content = await page.getTextContent();
			const text = content.items
				.map((item) => {
					if (!("str" in item)) return "";
					return `${item.str}${item.hasEOL ? "\n" : " "}`;
				})
				.join("")
				.trim();
			units.push({ number, text });
		}
		return { unit: "pages", units };
	} finally {
		await task.destroy();
	}
}

async function extractDocxSections(
	bytes: Uint8Array,
): Promise<ExtractedDocument> {
	const zip = await JSZip.loadAsync(bytes);
	const file = zip.file("word/document.xml");
	if (!file) throw new Error("DOCX is missing word/document.xml");
	const xml = await file.async("string");
	const document = new DOMParser({
		onError: (level, message) => {
			if (level !== "warning") throw new Error(message);
		},
	}).parseFromString(xml, "application/xml");
	if (!document.documentElement) throw new Error("DOCX document XML is empty");
	const paragraphs: Array<{ text: string; heading: boolean }> = [];
	let current = "";
	let heading = false;
	const visit = (node: Node) => {
		const name = node.localName;
		if (name === "t") {
			current += node.textContent ?? "";
			return;
		}
		if (name === "pStyle") {
			const value =
				(
					node as unknown as { getAttribute(name: string): string | null }
				).getAttribute("w:val") ?? "";
			if (/^(?:heading|title)/i.test(value)) heading = true;
		}
		if (name === "tab") current += "\t";
		if (name === "br" || name === "cr") current += "\n";
		for (let child = node.firstChild; child; child = child.nextSibling)
			visit(child);
		if (name === "tc") current += "\t";
		if (name === "p") {
			paragraphs.push({ text: current, heading });
			current = "";
			heading = false;
		}
	};
	visit(document.documentElement);
	if (current) paragraphs.push({ text: current, heading });
	const units: ExtractedDocument["units"] = [];
	let section: { title?: string; lines: string[] } = { lines: [] };
	const flush = () => {
		const text = section.lines.join("\n").trim();
		if (text || section.title)
			units.push({ number: units.length + 1, title: section.title, text });
		section = { lines: [] };
	};
	for (const paragraph of paragraphs) {
		if (paragraph.heading && paragraph.text.trim()) {
			flush();
			section.title = paragraph.text.trim();
			continue;
		}
		section.lines.push(paragraph.text);
		if (section.lines.length >= 40) flush();
	}
	flush();
	return { unit: "sections", units };
}

async function extractDocxText(
	bytes: Uint8Array,
	maxCharacters: number,
): Promise<{ text: string; truncated: boolean }> {
	const zip = await JSZip.loadAsync(bytes);
	const file = zip.file("word/document.xml");
	if (!file) throw new Error("DOCX is missing word/document.xml");
	const xml = await file.async("string");
	const document = new DOMParser({
		onError: (level, message) => {
			if (level !== "warning") throw new Error(message);
		},
	}).parseFromString(xml, "application/xml");
	const chunks: string[] = [];
	let length = 0;
	let truncated = false;
	const append = (value: string) => {
		if (!value || truncated) return;
		const remaining = maxCharacters - length;
		if (value.length > remaining) truncated = true;
		const part = value.slice(0, Math.max(0, remaining));
		chunks.push(part);
		length += part.length;
	};
	const visit = (node: Node) => {
		if (truncated) return;
		const name = node.localName;
		if (name === "t") {
			append(node.textContent ?? "");
			return;
		}
		if (name === "tab") append("\t");
		if (name === "br" || name === "cr") append("\n");
		for (let child = node.firstChild; child; child = child.nextSibling)
			visit(child);
		if (name === "p") append("\n");
		if (name === "tc") append("\t");
	};
	if (!document.documentElement) throw new Error("DOCX document XML is empty");
	visit(document.documentElement);
	return { text: chunks.join("").trim(), truncated };
}
