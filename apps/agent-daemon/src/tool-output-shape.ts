/**
 * Tidies a command's output before it goes into the transcript (which is
 * resent on every later round): colour codes, progress-bar redraws, runs of
 * blank lines and lines repeated many times in a row carry no information but
 * cost tokens. The caller then bounds and spills what is left. Small outputs
 * are returned untouched.
 */

const ESC = String.fromCharCode(27);
const ANSI = new RegExp(
	`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^\\u0007]*\\u0007`,
	"g",
);
const SHAPE_FROM = 2_000;
const MIN_REPEATS = 3;

export type ShapedOutput = {
	text: string;
	collapsed: number;
	changed: boolean;
};

/** Runs of identical consecutive lines (3+) become one line and a count. */
export function collapseRepeats(lines: string[]): {
	lines: string[];
	collapsed: number;
} {
	const out: string[] = [];
	let collapsed = 0;
	for (let i = 0; i < lines.length; ) {
		let j = i + 1;
		while (j < lines.length && lines[j] === lines[i]) j++;
		const run = j - i;
		if (run >= MIN_REPEATS && lines[i]?.trim()) {
			out.push(lines[i] as string, `[line repeated ${run - 1} more times]`);
			collapsed += run - 1;
		} else {
			for (let k = i; k < j; k++) out.push(lines[k] as string);
		}
		i = j;
	}
	return { lines: out, collapsed };
}

export function shapeCommandOutput(raw: string): ShapedOutput {
	if (raw.length < SHAPE_FROM)
		return { text: raw, collapsed: 0, changed: false };
	const lines = raw
		.replace(ANSI, "")
		.split("\n")
		.map((line) => {
			const text = line.endsWith("\r") ? line.slice(0, -1) : line;
			// A progress bar redraws one line with carriage returns; only the
			// last state matters.
			const redraw = text.lastIndexOf("\r");
			return (redraw >= 0 ? text.slice(redraw + 1) : text).trimEnd();
		});
	const squeezed: string[] = [];
	let blanks = 0;
	for (const line of lines) {
		blanks = line === "" ? blanks + 1 : 0;
		if (blanks <= 2) squeezed.push(line);
	}
	const { lines: collapsedLines, collapsed } = collapseRepeats(squeezed);
	let text = collapsedLines.join("\n");
	if (collapsed > 0)
		text += `\n[Tidied: ${collapsed.toLocaleString("en-US")} repeated lines collapsed.]`;
	return { text, collapsed, changed: text !== raw };
}
