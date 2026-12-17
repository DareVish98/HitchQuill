/** Terminal text helpers: display width, ANSI-aware wrapping and colours. */

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches escape codes
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI, "");
}

/** Columns one code point takes: 0 for combining marks, 2 for wide ones. */
export function charWidth(point: number): number {
	if (point === 0 || point < 32 || (point >= 0x7f && point < 0xa0)) return 0;
	if (
		(point >= 0x300 && point <= 0x36f) ||
		(point >= 0x200b && point <= 0x200f) ||
		(point >= 0xfe00 && point <= 0xfe0f)
	)
		return 0;
	if (
		(point >= 0x1100 && point <= 0x115f) ||
		(point >= 0x2e80 && point <= 0xa4cf) ||
		(point >= 0xac00 && point <= 0xd7a3) ||
		(point >= 0xf900 && point <= 0xfaff) ||
		(point >= 0xfe30 && point <= 0xfe4f) ||
		(point >= 0xff00 && point <= 0xff60) ||
		(point >= 0xffe0 && point <= 0xffe6) ||
		(point >= 0x1f300 && point <= 0x1f64f) ||
		(point >= 0x1f900 && point <= 0x1f9ff) ||
		(point >= 0x20000 && point <= 0x3fffd)
	)
		return 2;
	return 1;
}

/** Columns the text takes on screen, escape codes excluded. */
export function displayWidth(text: string): number {
	let width = 0;
	for (const char of stripAnsi(text))
		width += charWidth(char.codePointAt(0) ?? 0);
	return width;
}

/** Splits a line into rows of at most `width` columns, keeping escape codes
 * and re-opening the active style on each new row. */
export function wrapLine(line: string, width: number): string[] {
	const limit = Math.max(1, width);
	if (displayWidth(line) <= limit) return [line];
	const rows: string[] = [];
	let row = "";
	let used = 0;
	let style = "";
	let index = 0;
	while (index < line.length) {
		ANSI.lastIndex = index;
		const code = line[index] === "\u001b" ? ANSI.exec(line) : null;
		if (code && code.index === index) {
			row += code[0];
			style = code[0] === "\u001b[0m" ? "" : style + code[0];
			index += code[0].length;
			continue;
		}
		const point = line.codePointAt(index) ?? 0;
		const char = String.fromCodePoint(point);
		const size = charWidth(point);
		if (used + size > limit) {
			rows.push(style ? `${row}\u001b[0m` : row);
			row = style;
			used = 0;
		}
		row += char;
		used += size;
		index += char.length;
	}
	rows.push(row);
	return rows;
}

export function wrapText(text: string, width: number): string[] {
	return text.split("\n").flatMap((line) => wrapLine(line, width));
}

/** Cuts the text to `width` columns, with an ellipsis when it was longer. */
export function truncate(text: string, width: number): string {
	if (displayWidth(text) <= width) return text;
	let out = "";
	let used = 0;
	for (const char of stripAnsi(text)) {
		const size = charWidth(char.codePointAt(0) ?? 0);
		if (used + size > width - 1) break;
		out += char;
		used += size;
	}
	return `${out}…`;
}

export function padEndWidth(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

export type Palette = {
	bold(text: string): string;
	dim(text: string): string;
	italic(text: string): string;
	red(text: string): string;
	green(text: string): string;
	yellow(text: string): string;
	blue(text: string): string;
	magenta(text: string): string;
	cyan(text: string): string;
	gray(text: string): string;
	inverse(text: string): string;
	/** HitchQuill's accent (prompts, the spinner, selected menu rows). */
	accent(text: string): string;
	/** The mascot's eyes: the brand red-orange, #FF3915. */
	eyes(text: string): string;
};

const style =
	(open: string, close: string) =>
	(text: string): string =>
		text ? `\u001b[${open}m${text}\u001b[${close}m` : text;

export function palette(
	color: boolean,
	truecolor = /^(truecolor|24bit)$/i.test(process.env.COLORTERM ?? ""),
): Palette {
	if (!color) {
		const same = (text: string) => text;
		return {
			bold: same,
			dim: same,
			italic: same,
			red: same,
			green: same,
			yellow: same,
			blue: same,
			magenta: same,
			cyan: same,
			gray: same,
			inverse: same,
			accent: same,
			eyes: same,
		};
	}
	return {
		bold: style("1", "22"),
		dim: style("2", "22"),
		italic: style("3", "23"),
		red: style("31", "39"),
		green: style("32", "39"),
		yellow: style("33", "39"),
		blue: style("34", "39"),
		magenta: style("35", "39"),
		cyan: style("36", "39"),
		gray: style("90", "39"),
		inverse: style("7", "27"),
		accent: style("38;5;209", "39"),
		eyes: style(truecolor ? "38;2;255;57;21" : "38;5;202", "39"),
	};
}

export function plural(count: number, word: string, many = `${word}s`): string {
	return `${count} ${count === 1 ? word : many}`;
}

/** 1234 → "1.2k", like the token counts Claude Code shows. */
export function compactNumber(value: number): string {
	if (value < 1_000) return String(Math.round(value));
	if (value < 1_000_000)
		return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}k`;
	return `${(value / 1_000_000).toFixed(1)}M`;
}

export function elapsed(ms: number): string {
	const seconds = Math.floor(ms / 1_000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
