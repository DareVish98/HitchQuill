/** Collects lines of output up to a character budget, cutting at a line. */
export class TextBudget {
	readonly lines: string[] = [];
	truncated = false;
	private used = 0;

	constructor(readonly max: number) {}

	/** Adds a line; false (and truncated) once it would not fit. */
	add(line: string): boolean {
		if (this.truncated) return false;
		const cost = line.length + 1;
		if (this.used + cost > this.max && this.lines.length > 0) {
			this.truncated = true;
			return false;
		}
		// A single line longer than the whole budget is cut, not dropped.
		const cut = cost > this.max;
		const kept = cut ? `${line.slice(0, Math.max(0, this.max - 2))}…` : line;
		if (cut) this.truncated = true;
		this.lines.push(kept);
		this.used += kept.length + 1;
		return true;
	}

	/** Adds a line cut to whatever room is left, so a first row that is wider
	 * than the whole budget still shows something. Marks the output cut. */
	addClipped(line: string): void {
		const room = Math.max(40, this.max - this.used - 2);
		this.lines.push(line.length > room ? `${line.slice(0, room)}…` : line);
		this.used += Math.min(line.length, room) + 2;
		this.truncated = true;
	}

	get text(): string {
		return this.lines.join("\n");
	}
}

/** A number with thousands separators, for notes. */
export function count(value: number): string {
	return value.toLocaleString("en-US");
}

/** Page ranges as asked ("5-" has no end): validated, not yet tied to a total. */
export function parsePageRanges(
	spec: string,
): Array<[number, number | undefined]> {
	const ranges: Array<[number, number | undefined]> = [];
	for (const part of spec.split(",")) {
		const piece = part.trim();
		const match = /^(\d{1,6})(?:(-)(\d{1,6})?)?$/.exec(piece);
		if (!match)
			throw new Error(`"${spec}" is not a page list; use something like 1-3,7`);
		const from = Number(match[1]);
		const to = match[2] ? (match[3] ? Number(match[3]) : undefined) : from;
		if (from < 1 || (to !== undefined && to < from))
			throw new Error(`"${piece}" is not a valid page range`);
		ranges.push([from, to]);
	}
	if (ranges.length > 200) throw new Error("that page list is too long");
	return ranges;
}

/** Ranges as the pages 2, 3, 4 and 7 (ascending, within `total`); pages past
 * the end are dropped and reported in `outOfRange`. */
export function expandPageRanges(
	ranges: Array<[number, number | undefined]>,
	total: number,
): { pages: number[]; outOfRange: number[] } {
	const wanted = new Set<number>();
	const outOfRange: number[] = [];
	for (const [from, to] of ranges) {
		const last = to ?? total;
		for (let page = from; page <= last; page++) {
			if (page > total) {
				if (outOfRange.length < 5) outOfRange.push(page);
				if (page - from > 5) break;
				continue;
			}
			wanted.add(page);
		}
	}
	return { pages: [...wanted].sort((a, b) => a - b), outOfRange };
}

/** "2-4,7" as the pages 2, 3, 4 and 7 ("5-" runs to the end). */
export function parsePageList(
	spec: string,
	total: number,
): { pages: number[]; outOfRange: number[] } {
	return expandPageRanges(parsePageRanges(spec), total);
}

/** Cuts long cell or paragraph text, keeping one line. */
export function oneLine(text: string, limit: number): string {
	const flat = text.replace(/\r\n|\r|\n/g, " ⏎ ").replace(/\t/g, " ");
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}
