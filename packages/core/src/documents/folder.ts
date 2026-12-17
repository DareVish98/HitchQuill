import { type Dirent, lstatSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { type DocumentKind, documentKind, readDocument } from "./index.js";

export type FolderOptions = {
	/** Look inside sub-folders too (up to 4 levels deep). Default false. */
	recursive?: boolean;
	/** Total characters of text across every file (default 30,000; most 120,000). */
	maxChars?: number;
	/** Most documents read (default 40; most 200). The newest come first. */
	maxFiles?: number;
	/** "excerpt" reads the start of each document; "list" only names and sizes them. */
	detail?: "excerpt" | "list";
};

export type FolderFile = {
	path: string;
	kind: DocumentKind;
	bytes: number;
	modified: string;
	status: "read" | "listed" | "skipped" | "failed";
	chars: number;
	pageCount?: number;
	sheets?: string[];
	problem?: string;
};

export type FolderSummary = {
	/** What to show a model: one block per document, within the budget. */
	text: string;
	files: FolderFile[];
	notes: string[];
};

const DEFAULT_CHARS = 30_000;
const MAX_CHARS = 120_000;
const DEFAULT_FILES = 40;
const MAX_FILES = 200;
const MAX_DEPTH = 4;
const MAX_ENTRIES = 5000;
const TIME_BUDGET_MS = 45_000;
/** A document this large is listed, never opened, in a folder summary. */
const MAX_DOCUMENT_BYTES = 150 * 1024 * 1024;

/** A file name as one line of text: line breaks and other control characters
 * would let a name write its own lines into what a model reads. */
export function oneLineName(name: string): string {
	let out = "";
	let gap = false;
	for (const char of name) {
		const code = char.codePointAt(0) ?? 0;
		const control =
			code < 0x20 ||
			(code >= 0x7f && code <= 0x9f) ||
			code === 0x2028 ||
			code === 0x2029;
		if (control) gap = true;
		else {
			if (gap && out) out += " ";
			gap = false;
			out += char;
		}
	}
	return out.trim();
}
const SKIPPED_FOLDERS = new Set([
	"node_modules",
	"__MACOSX",
	"Library",
	"$RECYCLE.BIN",
]);

type Found = { path: string; bytes: number; modifiedMs: number };

async function walk(
	root: string,
	recursive: boolean,
): Promise<{ docs: Found[]; others: Map<string, number>; capped: boolean }> {
	const docs: Found[] = [];
	const others = new Map<string, number>();
	let seen = 0;
	let capped = false;
	const visit = async (dir: string, depth: number): Promise<void> => {
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			if (depth === 0) throw error;
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (capped) return;
			if (entry.name.startsWith(".") || entry.name.startsWith("~$")) continue;
			if (++seen > MAX_ENTRIES) {
				capped = true;
				return;
			}
			const full = join(dir, entry.name);
			// Symbolic links are never followed, so a folder cannot point the walk elsewhere.
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				if (recursive && depth < MAX_DEPTH && !SKIPPED_FOLDERS.has(entry.name))
					await visit(full, depth + 1);
				continue;
			}
			if (!entry.isFile()) continue;
			if (documentKind(entry.name)) {
				try {
					const info = lstatSync(full);
					docs.push({ path: full, bytes: info.size, modifiedMs: info.mtimeMs });
				} catch {
					// vanished between listing and reading
				}
			} else {
				const dot = entry.name.lastIndexOf(".");
				const ext =
					dot > 0 ? entry.name.slice(dot).toLowerCase() : "(no extension)";
				others.set(ext, (others.get(ext) ?? 0) + 1);
			}
		}
	};
	await visit(root, 0);
	return { docs, others, capped };
}

const sizeText = (bytes: number): string =>
	bytes >= 1_048_576
		? `${(bytes / 1_048_576).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;

/**
 * Reads the start of every spreadsheet, Word document, slide deck and PDF in a
 * folder, newest first, inside a fixed character budget so a big folder costs a
 * bounded amount. Nothing is written. Other files are only counted.
 */
export async function readFolder(
	folder: string,
	options: FolderOptions = {},
): Promise<FolderSummary> {
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(folder);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`folder not found: ${folder}`);
		throw error;
	}
	if (!info.isDirectory())
		throw new Error(`${folder} is not a folder; use read_document for a file`);
	const budget = Math.min(
		Math.max(options.maxChars ?? DEFAULT_CHARS, 1000),
		MAX_CHARS,
	);
	const limit = Math.min(
		Math.max(Math.floor(options.maxFiles ?? DEFAULT_FILES), 1),
		MAX_FILES,
	);
	const detail = options.detail ?? "excerpt";
	const { docs, others, capped } = await walk(
		folder,
		options.recursive === true,
	);
	docs.sort(
		(a, b) => b.modifiedMs - a.modifiedMs || a.path.localeCompare(b.path),
	);
	const chosen = docs.slice(0, limit);
	const notes: string[] = [];
	if (!docs.length)
		notes.push(
			"No spreadsheets, Word documents, slide decks or PDFs here" +
				(options.recursive
					? "."
					: "; pass recursive to look inside sub-folders."),
		);
	if (docs.length > chosen.length)
		notes.push(
			`${docs.length - chosen.length} older document${docs.length - chosen.length === 1 ? " was" : "s were"} not read (${limit} at most; the newest come first). Raise maxFiles or point at a narrower folder.`,
		);
	if (capped)
		notes.push(
			`The folder is very large; only the first ${MAX_ENTRIES} entries were looked at.`,
		);
	if (others.size) {
		const total = [...others.values()].reduce((a, b) => a + b, 0);
		const top = [...others.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([ext, count]) => `${ext} ×${count}`)
			.join(", ");
		notes.push(
			`${total} other file${total === 1 ? "" : "s"} not read (${top}).`,
		);
	}
	const started = Date.now();
	let timedOut = false;
	let spent = 0;
	const files: FolderFile[] = [];
	const blocks: string[] = [];
	for (const [index, doc] of chosen.entries()) {
		const name = relative(folder, doc.path).split(sep).join("/");
		const base: FolderFile = {
			path: name,
			kind: documentKind(doc.path) as DocumentKind,
			bytes: doc.bytes,
			modified: new Date(doc.modifiedMs).toISOString().slice(0, 10),
			status: "listed",
			chars: 0,
		};
		const head = `## ${oneLineName(name)} (${base.kind}, ${sizeText(doc.bytes)}, modified ${base.modified})`;
		// The time limit holds in both modes: even a listing opens each document.
		const outOfTime = Date.now() - started > TIME_BUDGET_MS;
		const outOfBudget = outOfTime || (detail === "excerpt" && spent >= budget);
		if (outOfBudget) {
			timedOut = timedOut || outOfTime;
			files.push({ ...base, status: "skipped" });
			blocks.push(
				`${head}\n(not read: ${outOfTime ? "the time limit was reached" : "the folder's text budget was used up"})`,
			);
			continue;
		}
		if (doc.bytes > MAX_DOCUMENT_BYTES) {
			files.push({
				...base,
				status: "skipped",
				problem: "too large to open here",
			});
			blocks.push(`${head}\n(not read: too large to open here)`);
			continue;
		}
		// What is left is shared evenly among the documents still to read, so a short
		// one frees budget for the longer ones after it.
		const share = Math.max(
			500,
			Math.floor((budget - spent) / (chosen.length - index)),
		);
		try {
			const content = await readDocument(doc.path, {
				maxChars: detail === "list" ? 500 : share,
				// A PDF or deck is judged by its opening; later pages cost time and tokens.
				...(detail === "excerpt" &&
				(base.kind === "pdf" || base.kind === "pptx")
					? { pages: "1-3" }
					: {}),
			});
			base.pageCount = content.pageCount;
			base.sheets = content.sheets?.map((sheet) => sheet.name);
			const facts = [
				content.pageCount
					? `${content.pageCount} ${base.kind === "pptx" ? "slides" : "pages"}`
					: "",
				content.sheets?.length
					? `sheets: ${content.sheets.map((s) => `${s.name} (${s.rows} rows)`).join(", ")}`
					: "",
			]
				.filter(Boolean)
				.join("; ");
			if (detail === "list") {
				files.push(base);
				blocks.push(`${head}${facts ? `\n${facts}` : ""}`);
				continue;
			}
			const text = content.text.trim();
			spent += text.length;
			files.push({ ...base, status: "read", chars: text.length });
			blocks.push(
				[
					head,
					facts,
					text || "(no text found)",
					content.truncated
						? "… (excerpt only; read_document gives the rest)"
						: "",
					...content.notes.map((note) => `note: ${note}`),
				]
					.filter(Boolean)
					.join("\n"),
			);
		} catch (error) {
			const problem = error instanceof Error ? error.message : String(error);
			files.push({ ...base, status: "failed", problem });
			blocks.push(`${head}\n(could not be read: ${problem})`);
		}
	}
	const failed = files.filter((file) => file.status === "failed").length;
	if (failed)
		notes.push(
			`${failed} document${failed === 1 ? "" : "s"} could not be read (see each entry).`,
		);
	if (timedOut)
		notes.push(
			"Some documents were not read because reading the folder took too long; ask about specific files or a narrower folder.",
		);
	if (files.some((file) => file.status === "skipped"))
		notes.push(
			"Some documents were not read (the text budget or time ran out, or they were too large); raise maxChars or ask about specific files.",
		);
	return { text: blocks.join("\n\n"), files, notes };
}
