import { readFile, stat } from "node:fs/promises";

/** Lines returned by one read_file call when no limit is given. */
export const READ_FILE_DEFAULT_LINES = 2_000;
/** Lines longer than this are shortened with a visible marker. */
export const READ_FILE_MAX_LINE_CHARS = 2_000;
/** Largest single read (estimated tokens, chars / 4). */
export const READ_FILE_MAX_TOKENS = 25_000;
/** Most pages or sections one paged document read returns. */
export const READ_FILE_MAX_PAGES = 20;

export type FileReadWindow = {
	offset?: number;
	limit?: number;
	pages?: string;
};

/** Marker lines written into extracted document text (PDF pages, DOCX
 * sections). read_file's `pages` option selects between them. */
const PAGE_MARKER = /^\[(Page|Section) (\d+)(?:[:\]])/;

export function shortenLine(line: string, maxChars = READ_FILE_MAX_LINE_CHARS) {
	if (line.length <= maxChars) return { line, shortened: false };
	return {
		line: `${line.slice(0, maxChars)}… [line shortened: ${line.length.toLocaleString("en-US")} characters]`,
		shortened: true,
	};
}

function splitLines(text: string): string[] {
	const lines = text.split(/\r?\n/);
	// A trailing newline does not start another line.
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines;
}

function parsePageRange(value: string): { first: number; last: number } {
	const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(value);
	if (!match)
		throw new Error(`pages must look like "3" or "3-7", not "${value}"`);
	const first = Number(match[1]);
	const last = Number(match[2] ?? match[1]);
	if (first < 1 || last < first)
		throw new Error(`pages range "${value}" is empty or reversed`);
	if (last - first + 1 > READ_FILE_MAX_PAGES)
		throw new Error(
			`pages range "${value}" asks for ${last - first + 1} pages; read at most ${READ_FILE_MAX_PAGES} per call`,
		);
	return { first, last };
}

/**
 * Claude-Code-style windowed read. With no window and a file that fits in one
 * read, returns the raw content unchanged (so edit tools see exact text).
 * Otherwise returns the selected lines under a header the model cannot miss,
 * shortening very long lines. A selection over the per-call token cap is
 * refused with guidance instead of being silently truncated.
 */
export async function readFileWindow(
	target: string,
	window: FileReadWindow = {},
	displayPath = target,
): Promise<string> {
	const metadata = await stat(target);
	if (!metadata.isFile())
		throw new Error(`${displayPath} is not a regular file`);
	const text = await readFile(target, "utf8");
	const lines = splitLines(text);
	const total = lines.length;
	let first = 1;
	let last = Math.min(total, READ_FILE_DEFAULT_LINES);
	let unit = "";
	if (window.pages) {
		const range = parsePageRange(window.pages);
		const starts: Array<{ number: number; line: number; kind: string }> = [];
		lines.forEach((line, index) => {
			const marker = PAGE_MARKER.exec(line);
			if (marker)
				starts.push({
					number: Number(marker[2]),
					line: index + 1,
					kind: marker[1] ?? "Page",
				});
		});
		if (!starts.length)
			throw new Error(
				`${displayPath} has no [Page N] or [Section N] markers; use offset/limit instead of pages`,
			);
		const begin = starts.find((start) => start.number >= range.first);
		if (!begin)
			throw new Error(
				`${displayPath} has ${starts.at(-1)?.number ?? 0} ${starts[0]?.kind.toLowerCase() ?? "page"}s; ${window.pages} is out of range`,
			);
		const after = starts.find((start) => start.number > range.last);
		first = begin.line;
		last = after ? after.line - 1 : total;
		unit = `${starts[0]?.kind.toLowerCase() ?? "page"}s ${range.first}${range.last !== range.first ? `–${range.last}` : ""} of ${starts.at(-1)?.number ?? 0}, `;
	} else if (window.offset !== undefined || window.limit !== undefined) {
		first = Math.max(1, window.offset ?? 1);
		const limit = Math.max(1, window.limit ?? READ_FILE_DEFAULT_LINES);
		if (total > 0 && first > total)
			throw new Error(
				`offset ${first} is past the end of ${displayPath} (${total.toLocaleString("en-US")} lines)`,
			);
		last = Math.min(total, first + limit - 1);
	}
	let shortened = 0;
	const selected = lines.slice(first - 1, last).map((line) => {
		const result = shortenLine(line);
		if (result.shortened) shortened++;
		return result.line;
	});
	const body = selected.join("\n");
	if (Math.ceil(body.length / 4) > READ_FILE_MAX_TOKENS) {
		const linesAsked = last - first + 1;
		const perLine = Math.max(1, body.length / Math.max(1, linesAsked));
		const fit = Math.max(1, Math.floor((READ_FILE_MAX_TOKENS * 4) / perLine));
		return `[File too large for one read: ${displayPath} lines ${first.toLocaleString("en-US")}–${last.toLocaleString("en-US")} are about ${Math.ceil(body.length / 4).toLocaleString("en-US")} tokens, over the ${READ_FILE_MAX_TOKENS.toLocaleString("en-US")}-token limit for one read_file call. Nothing was returned. Use grep_search to find the part you need first, then call read_file with offset/limit (about ${fit.toLocaleString("en-US")} lines at a time fits).]`;
	}
	const whole = first === 1 && last === total && shortened === 0 && !unit;
	if (whole) return text;
	const more =
		last < total ? ` · continue with offset ${last + 1}` : " · end of file";
	const header = `[${displayPath} · ${unit}showing lines ${first.toLocaleString("en-US")}–${last.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}${shortened ? ` · ${shortened.toLocaleString("en-US")} long line${shortened === 1 ? "" : "s"} shortened` : ""}${more}]`;
	return `${header}\n${body}`;
}
