/**
 * How an attached file becomes prompt text — Claude Code's Read semantics.
 *
 * - A file up to the inline limit (default 25K tokens) is included whole.
 * - A larger file includes its first page (default lines 1–2,000, long lines
 *   shortened) under a header the model cannot miss, naming the size, line
 *   count and sha256, and telling the agent to read the rest with read_file
 *   offset/limit. Nothing is ever cut silently.
 * - PDF/DOCX text is extracted whole; a large document includes a page or
 *   section index plus the leading pages that fit, and the agent reads more
 *   with read_file `pages`.
 *
 * Pure (no editor API) so it can be unit-tested directly.
 */
import { createHash } from "node:crypto";
import { basename, extname } from "node:path";

export const DEFAULT_INLINE_TOKENS = 25_000;
export const DEFAULT_PAGE_LINES = 2_000;
export const MAX_LINE_CHARS = 2_000;
export const MAX_PAGES_PER_READ = 20;

export type TextEncodingName =
	| "utf-8"
	| "utf-16le"
	| "utf-16be"
	| "windows-1252";

export type DecodedText =
	| { ok: true; text: string; encoding: TextEncodingName }
	| { ok: false; reason: string };

export interface AttachmentLimits {
	inlineTokens: number;
	pageLines: number;
	maxLineChars?: number;
}

export interface AttachmentInfo {
	/** Path shown to the model and in the chip. */
	displayPath: string;
	/** Path the agent passes to read_file for the rest. */
	readPath?: string;
	sizeBytes: number;
	sha256: string;
	language?: string;
	encoding?: TextEncodingName;
	/** Extra fact for the header, e.g. "unsaved editor contents". */
	note?: string;
	/** Line count of the whole file when `text` is only its readable prefix
	 * (files too big to load at once). Forces the paged view. */
	knownTotalLines?: number;
}

export interface AttachmentView {
	content: string;
	state: "attached" | "paged";
	unit: "lines" | "pages" | "sections";
	totalUnits: number;
	shownUnits: number;
	totalLines: number;
	shownLines: number;
	shortenedLines: number;
	estimatedTokens: number;
}

export interface DocumentUnit {
	/** 1-based page or section number. */
	number: number;
	title?: string;
	text: string;
}

export const estimateTokens = (text: string): number =>
	Math.ceil(text.length / 4);

export function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function formatBytes(bytes: number): string {
	if (bytes < 1_000) return `${bytes} B`;
	if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
	return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

const count = (value: number) => value.toLocaleString("en-US");

export function splitLines(text: string): string[] {
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines;
}

/** UTF-8 (with or without BOM), UTF-16 with a BOM, or — for text that is not
 * valid UTF-8 but has no NUL bytes and few control characters — Windows-1252.
 * Anything else is reported as binary. */
export function decodeTextBytes(bytes: Uint8Array): DecodedText {
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe)
		return {
			ok: true,
			text: new TextDecoder("utf-16le").decode(bytes.subarray(2)),
			encoding: "utf-16le",
		};
	if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
		return {
			ok: true,
			text: new TextDecoder("utf-16be").decode(bytes.subarray(2)),
			encoding: "utf-16be",
		};
	const sample = bytes.subarray(0, Math.min(bytes.length, 65_536));
	if (sample.includes(0))
		return { ok: false, reason: "Binary file, not attached" };
	try {
		const text = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: false,
		}).decode(bytes);
		return { ok: true, text, encoding: "utf-8" };
	} catch {
		// Not UTF-8: fall through to the legacy single-byte check.
	}
	let control = 0;
	for (const byte of sample)
		if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control++;
	if (control / Math.max(1, sample.length) > 0.02)
		return { ok: false, reason: "Binary file, not attached" };
	return {
		ok: true,
		text: new TextDecoder("windows-1252").decode(bytes),
		encoding: "windows-1252",
	};
}

const LANGUAGES: Record<string, string> = {
	".ts": "TypeScript",
	".tsx": "TypeScript",
	".js": "JavaScript",
	".mjs": "JavaScript",
	".cjs": "JavaScript",
	".jsx": "JavaScript",
	".json": "JSON",
	".md": "Markdown",
	".py": "Python",
	".cs": "C#",
	".kt": "Kotlin",
	".java": "Java",
	".go": "Go",
	".rs": "Rust",
	".rb": "Ruby",
	".sql": "SQL",
	".css": "CSS",
	".html": "HTML",
	".xml": "XML",
	".yaml": "YAML",
	".yml": "YAML",
	".toml": "TOML",
	".csv": "CSV",
	".sh": "Shell",
	".ipynb": "Jupyter notebook",
	".pdf": "PDF",
	".docx": "Word document",
};

export function languageForPath(path: string): string | undefined {
	const base = basename(path).toLowerCase();
	if (base.endsWith(".lock") || base === "package-lock.json") return "Lockfile";
	return LANGUAGES[extname(base)];
}

/** Built-in secret patterns that are never attached (cannot be disabled). */
export function secretPathReason(path: string): string | undefined {
	const base = basename(path).toLowerCase();
	if (/^\.env(?:\.|$)/.test(base))
		return "Looks like an environment secrets file (.env), not attached";
	if (/\.(?:pem|key|p12|pfx|keystore|jks|der|crt|cer)$/.test(base))
		return "Looks like a key or certificate, not attached";
	if (
		/^(?:id_rsa|id_ed25519|id_ecdsa|\.npmrc|\.pypirc|\.netrc|credentials)$/.test(
			base,
		)
	)
		return "Looks like a credentials file, not attached";
	return undefined;
}

const BINARY_EXTENSIONS =
	/\.(?:sqlite|db|zip|gz|tgz|tar|7z|rar|bz2|xz|woff2?|ttf|otf|eot|ico|exe|dll|so|dylib|class|jar|wasm|bin|o|a|pyc|mp3|mp4|mov|avi|wav|flac|bmp|tiff?|heic|psd|xlsx|pptx|doc|xls|ppt)$/i;

export function binaryPathReason(path: string): string | undefined {
	return BINARY_EXTENSIONS.test(path) ? "Binary file, not attached" : undefined;
}

/** Render a Jupyter notebook as readable cells (sources plus short text
 * outputs; images and HTML outputs are named, not inlined). */
export function notebookToText(json: string): string | undefined {
	let notebook: {
		cells?: Array<{
			cell_type?: string;
			source?: string | string[];
			outputs?: Array<Record<string, unknown>>;
		}>;
		metadata?: { kernelspec?: { language?: string } };
	};
	try {
		notebook = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (!Array.isArray(notebook.cells)) return undefined;
	const join = (value: unknown) =>
		Array.isArray(value)
			? value.join("")
			: typeof value === "string"
				? value
				: "";
	const parts: string[] = [];
	notebook.cells.forEach((cell, index) => {
		parts.push(`# %% [${cell.cell_type ?? "code"}] cell ${index + 1}`);
		parts.push(join(cell.source).replace(/\s+$/, ""));
		for (const output of cell.outputs ?? []) {
			const data = (output.data ?? {}) as Record<string, unknown>;
			const text = join(output.text ?? data["text/plain"]);
			if (text) {
				const trimmed =
					text.length > 2_000
						? `${text.slice(0, 2_000)}… [output shortened]`
						: text;
				parts.push(`# output:\n${trimmed.replace(/\s+$/, "")}`);
			}
			const media = Object.keys(data).filter((key) => key !== "text/plain");
			if (media.length) parts.push(`# output: [${media.join(", ")} not shown]`);
		}
	});
	return `${parts.join("\n")}\n`;
}

function header(info: AttachmentInfo, shown: string, readHint: string): string {
	const facts = [
		`Attached file ${info.displayPath}`,
		shown,
		formatBytes(info.sizeBytes),
		info.language,
		info.encoding && info.encoding !== "utf-8"
			? `decoded from ${info.encoding}`
			: undefined,
		info.note,
		`sha256 ${info.sha256.slice(0, 16)}`,
		readHint,
	].filter(Boolean);
	return `[${facts.join(" · ")}]`;
}

/** Whole text when it fits; otherwise the first page under a header. */
export function attachmentView(
	text: string,
	info: AttachmentInfo,
	limits: AttachmentLimits,
): AttachmentView {
	const lines = splitLines(text);
	const totalLines = Math.max(
		info.knownTotalLines ?? 0,
		text ? lines.length : 0,
	);
	if (
		info.knownTotalLines === undefined &&
		estimateTokens(text) <= limits.inlineTokens
	)
		return {
			content: text,
			state: "attached",
			unit: "lines",
			totalUnits: totalLines,
			shownUnits: totalLines,
			totalLines,
			shownLines: totalLines,
			shortenedLines: 0,
			estimatedTokens: estimateTokens(text),
		};
	const maxLine = limits.maxLineChars ?? MAX_LINE_CHARS;
	const budget = Math.max(1_000, limits.inlineTokens * 4 - 600);
	const page: string[] = [];
	let used = 0;
	let shortenedLines = 0;
	for (const line of lines) {
		if (page.length >= Math.max(1, limits.pageLines)) break;
		const shortened =
			line.length > maxLine
				? `${line.slice(0, maxLine)}… [line shortened: ${count(line.length)} characters]`
				: line;
		if (page.length > 0 && used + shortened.length + 1 > budget) break;
		if (shortened !== line) shortenedLines++;
		page.push(shortened);
		used += shortened.length + 1;
	}
	const shownLines = page.length;
	const readPath = info.readPath ?? info.displayPath;
	const top = header(
		info,
		`showing lines 1–${count(shownLines)} of ${count(totalLines)}${shortenedLines ? ` (${count(shortenedLines)} long line${shortenedLines === 1 ? "" : "s"} shortened)` : ""}`,
		`read the rest with read_file using offset/limit`,
	);
	const bottom = `[End of the included first page of ${info.displayPath}. Lines ${count(shownLines + 1)}–${count(totalLines)} are not shown: call read_file with path "${readPath}", offset ${shownLines + 1}, limit ${limits.pageLines} (grep_search first to find the part you need). Do not guess at unseen content.]`;
	const content = `${top}\n${page.join("\n")}\n${bottom}`;
	return {
		content,
		state: "paged",
		unit: "lines",
		totalUnits: totalLines,
		shownUnits: shownLines,
		totalLines,
		shownLines,
		shortenedLines,
		estimatedTokens: estimateTokens(content),
	};
}

/** Extracted document text with [Page N] / [Section N: title] markers — the
 * form both the prompt and the read_file `pages` option understand. */
export function documentText(
	units: DocumentUnit[],
	unit: "pages" | "sections",
): string {
	return units
		.map((item) =>
			unit === "pages"
				? `[Page ${item.number}]\n${item.text}`
				: `[Section ${item.number}${item.title ? `: ${item.title}` : ""}]\n${item.text}`,
		)
		.join("\n\n");
}

/** Whole document when it fits; otherwise an index of every page/section and
 * as many leading pages as fit, under a header naming how to read more. */
export function documentView(
	units: DocumentUnit[],
	unit: "pages" | "sections",
	info: AttachmentInfo,
	limits: AttachmentLimits,
): AttachmentView {
	const full = documentText(units, unit);
	const totalLines = splitLines(full).length;
	if (estimateTokens(full) <= limits.inlineTokens)
		return {
			content: full,
			state: "attached",
			unit,
			totalUnits: units.length,
			shownUnits: units.length,
			totalLines,
			shownLines: totalLines,
			shortenedLines: 0,
			estimatedTokens: estimateTokens(full),
		};
	const label = unit === "pages" ? "Page" : "Section";
	const index = units.map((item) => {
		const first =
			item.title ||
			item.text
				.split(/\r?\n/)
				.find((line) => line.trim())
				?.trim() ||
			"(no text)";
		return `${label} ${item.number}: ${first.length > 100 ? `${first.slice(0, 100)}…` : first}`;
	});
	let indexText = `${label} index (${count(units.length)} ${unit}):\n${index.join("\n")}`;
	const budget = Math.max(1_000, limits.inlineTokens * 4 - 800);
	if (indexText.length > budget / 2)
		indexText = `${indexText.slice(0, Math.floor(budget / 2))}\n… [index shortened]`;
	let shown = 0;
	const included: string[] = [];
	let used = indexText.length;
	for (const item of units) {
		const block = documentText([item], unit);
		if (used + block.length + 2 > budget) break;
		included.push(block);
		used += block.length + 2;
		shown++;
	}
	const readPath = info.readPath ?? info.displayPath;
	const next = shown + 1;
	const last = Math.min(units.length, shown + MAX_PAGES_PER_READ);
	const top = header(
		info,
		`${count(units.length)} ${unit} · showing ${unit} 1–${count(shown)}`,
		`read more with read_file path "${readPath}" pages "${next}-${last}" (at most ${MAX_PAGES_PER_READ} per call)`,
	);
	const content = [
		top,
		indexText,
		...included,
		`[End of the included ${unit} of ${info.displayPath}. ${label}s ${count(next)}–${count(units.length)} are not shown: read them with read_file path "${readPath}" and pages, at most ${MAX_PAGES_PER_READ} per call. Do not guess at unseen content.]`,
	].join("\n\n");
	return {
		content,
		state: "paged",
		unit,
		totalUnits: units.length,
		shownUnits: shown,
		totalLines,
		shownLines: splitLines(included.join("\n\n")).length,
		shortenedLines: 0,
		estimatedTokens: estimateTokens(content),
	};
}

/** Short chip wording for a successful attachment. */
export function attachmentStateLabel(view: {
	state?: unknown;
	attachmentState?: unknown;
	unit?: unknown;
	shownUnits?: unknown;
	totalUnits?: unknown;
}): string {
	if ((view.state ?? view.attachmentState) !== "paged") return "Attached";
	return `First ${count(Number(view.shownUnits) || 0)} of ${count(Number(view.totalUnits) || 0)} ${String(view.unit ?? "lines")} · agent reads the rest`;
}
