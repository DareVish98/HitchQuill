import { maxOf } from "./util.js";
/**
 * Turns positioned pieces of text back into readable text.
 *
 * A PDF stores text as strings placed at coordinates, often one word (or one
 * letter) at a time. Reading order and spacing have to be rebuilt from the
 * geometry: group pieces that sit on one baseline into a line, order them left
 * to right, add a space only where the gap is wider than a space would be, and
 * join lines into paragraphs where the line spacing is ordinary leading.
 */

/** A shown string: where it starts, how wide it is, and how large. All in
 * page units (points), y growing upward as in PDF. */
export type TextRun = {
	text: string;
	x: number;
	y: number;
	width: number;
	size: number;
};

/** A visual line of text. */
export type TextLine = {
	text: string;
	x: number;
	xEnd: number;
	y: number;
	size: number;
};

/** A gap wider than this many font sizes is a space. */
const SPACE_GAP = 0.2;
/** A gap wider than this is a column or table cell boundary, not a space. */
const CELL_GAP = 1.8;
/** Baselines closer than this many font sizes are one line. */
const LINE_TOLERANCE = 0.4;
/** Line spacing up to this many font sizes is ordinary leading. */
const LEADING = 1.7;

const median = (values: number[]): number => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/** Text of one baseline's runs, left to right. */
function lineText(runs: TextRun[]): { text: string; xEnd: number } {
	let text = "";
	let previous: TextRun | undefined;
	let end = Number.NEGATIVE_INFINITY;
	for (const run of runs) {
		if (previous) {
			const size = Math.max(previous.size, run.size) || 1;
			// Text printed twice in the same place (a cheap bold) is read once.
			if (
				run.text === previous.text &&
				Math.abs(run.x - previous.x) < 0.1 * size
			)
				continue;
			const gap = run.x - end;
			if (gap > CELL_GAP * size) text += "\t";
			else if (
				gap > SPACE_GAP * size &&
				!text.endsWith(" ") &&
				!run.text.startsWith(" ")
			)
				text += " ";
		}
		text += run.text;
		end = Math.max(end, run.x + run.width);
		previous = run;
	}
	return { text: text.replace(/[ \t]+$/g, ""), xEnd: end };
}

/** Groups runs into visual lines, top to bottom, each ordered left to right. */
export function buildLines(runs: TextRun[]): TextLine[] {
	const usable = runs.filter(
		(run) =>
			run.text.trim() !== "" &&
			Number.isFinite(run.x) &&
			Number.isFinite(run.y),
	);
	// Top of the page first; within a line, left to right.
	usable.sort((a, b) => b.y - a.y || a.x - b.x);
	const groups: Array<{ y: number; size: number; runs: TextRun[] }> = [];
	for (const run of usable) {
		const group = groups.at(-1);
		const size = run.size || 1;
		if (
			group &&
			Math.abs(group.y - run.y) <= LINE_TOLERANCE * Math.max(size, group.size)
		) {
			group.runs.push(run);
			group.y = (group.y * (group.runs.length - 1) + run.y) / group.runs.length;
			group.size = Math.max(group.size, size);
		} else groups.push({ y: run.y, size, runs: [run] });
	}
	const lines: TextLine[] = [];
	for (const group of groups) {
		group.runs.sort((a, b) => a.x - b.x);
		const { text, xEnd } = lineText(group.runs);
		if (!text.trim()) continue;
		lines.push({
			text,
			x: group.runs[0]?.x ?? 0,
			xEnd,
			y: group.y,
			size: median(group.runs.map((run) => run.size)) || group.size,
		});
	}
	return lines;
}

const BULLET = /^(?:[•▪◦·‣∙●○■□–—*-]|o)\s|^\(?(?:\d{1,3}|[a-zA-Z])[.)]\s/;
const SENTENCE_END = /[.!?:;)"”]$/;

/**
 * Lines as paragraphs: lines at ordinary leading and the same size are joined
 * with a space (a hyphen at a line end is closed up), a larger gap leaves a
 * blank line, and table rows, list items and short closing lines stay on
 * their own lines.
 */
export function assembleParagraphs(lines: TextLine[]): string {
	if (!lines.length) return "";
	const widest = maxOf(
		lines.map((line) => line.xEnd - line.x),
		1,
	);
	let out = lines[0]?.text ?? "";
	for (let index = 1; index < lines.length; index++) {
		const above = lines[index - 1] as TextLine;
		const line = lines[index] as TextLine;
		const size = Math.max(above.size, line.size) || 1;
		const drop = above.y - line.y;
		const ordinary = drop > 0 && drop <= LEADING * size;
		const sameSize =
			Math.abs(above.size - line.size) <=
			0.12 * Math.max(above.size, line.size);
		const tabbed = above.text.includes("\t") || line.text.includes("\t");
		const startsItem = BULLET.test(line.text);
		const closesParagraph =
			above.xEnd - above.x < 0.65 * widest && SENTENCE_END.test(above.text);
		// A first-line indent starts a paragraph; but the wrapped lines of a list
		// item are indented past their bullet on purpose and belong to it.
		const indented = !BULLET.test(above.text) && line.x - above.x > 1.2 * size;
		if (
			ordinary &&
			sameSize &&
			!tabbed &&
			!startsItem &&
			!closesParagraph &&
			!indented
		) {
			if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(line.text))
				out = out.slice(0, -1) + line.text;
			else out += ` ${line.text}`;
		} else out += `${drop > LEADING * size ? "\n\n" : "\n"}${line.text}`;
	}
	return out;
}

/** The readable text of a page's runs. */
export function layoutText(runs: TextRun[]): string {
	return assembleParagraphs(buildLines(runs));
}

/** A rough advance for a character in a font with no width table, in
 * thousandths of the font size (for gap decisions only). */
export function estimateAdvance(char: string): number {
	if (char === " ") return 278;
	if (/[iljtf.,:;'|!]/.test(char)) return 280;
	if (/[mwMW@%]/.test(char)) return 820;
	if (/[A-Z]/.test(char)) return 670;
	if (/[0-9]/.test(char)) return 556;
	return 500;
}
