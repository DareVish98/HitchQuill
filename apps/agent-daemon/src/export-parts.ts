import { randomUUID } from "node:crypto";

/** The most characters one part of an export may hold. Escaped for the wire
 * (each quote or backslash becomes two characters) it stays well under the
 * largest message the daemon sends (MAX_MESSAGE_BYTES). */
export const MAX_EXPORT_PART_CHARS = 8 * 1024 * 1024;

type Kept = {
	pieces: string[];
	/** Where each piece starts in the whole export. */
	starts: number[];
	total: number;
	usedAt: number;
};

/**
 * Exports being read in parts. A big chat's export does not fit in one reply,
 * so it is made once, kept here while its parts are read, and let go after the
 * last one. Only a few are kept, and one nobody reads for a while is dropped,
 * so a window that stops asking cannot make the daemon hold them forever.
 */
export class ExportParts {
	private readonly kept = new Map<string, Kept>();

	constructor(
		private readonly maxKept = 3,
		private readonly idleMs = 5 * 60_000,
		private readonly now: () => number = Date.now,
	) {}

	/** Keeps an export made of these pieces; returns its id. */
	keep(pieces: string[]): string {
		this.dropIdle();
		const starts: number[] = [];
		let total = 0;
		for (const piece of pieces) {
			starts.push(total);
			total += piece.length;
		}
		const id = randomUUID();
		this.kept.set(id, { pieces, starts, total, usedAt: this.now() });
		while (this.kept.size > this.maxKept) {
			const oldest = this.kept.keys().next().value;
			if (oldest === undefined) break;
			this.kept.delete(oldest);
		}
		return id;
	}

	/** The part of an export from `offset`, at most `limit` characters, and
	 * where the next one starts; the export is let go after its last part. */
	read(
		id: string,
		offset: number,
		limit: number,
	): { content: string; total: number; next?: number } {
		this.dropIdle();
		const kept = this.kept.get(id);
		if (!kept)
			throw new Error(
				"This export is no longer kept (it was finished, or not read for a while). Export the chat again.",
			);
		kept.usedAt = this.now();
		const size = Math.max(1, Math.min(limit, MAX_EXPORT_PART_CHARS));
		const start = Math.min(offset, kept.total);
		let end = Math.min(start + size, kept.total);
		const text = slice(kept, start, end);
		// Never split a character made of two UTF-16 units across parts.
		let content = text;
		if (end < kept.total && content.length > 1) {
			const last = content.charCodeAt(content.length - 1);
			if (last >= 0xd800 && last <= 0xdbff) {
				content = content.slice(0, -1);
				end -= 1;
			}
		}
		if (end >= kept.total) {
			this.kept.delete(id);
			return { content, total: kept.total };
		}
		return { content, total: kept.total, next: end };
	}

	/** How many exports are kept (for tests). */
	get size(): number {
		return this.kept.size;
	}

	private dropIdle(): void {
		const cutoff = this.now() - this.idleMs;
		for (const [id, kept] of this.kept)
			if (kept.usedAt < cutoff) this.kept.delete(id);
	}
}

function slice(kept: Kept, start: number, end: number): string {
	if (start >= end) return "";
	// The last piece that starts at or before `start`.
	let low = 0;
	let high = kept.starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if ((kept.starts[middle] ?? 0) <= start) low = middle;
		else high = middle - 1;
	}
	const out: string[] = [];
	for (let index = low; index < kept.pieces.length; index++) {
		const pieceStart = kept.starts[index] ?? 0;
		if (pieceStart >= end) break;
		const piece = kept.pieces[index] ?? "";
		out.push(
			piece.slice(
				Math.max(0, start - pieceStart),
				Math.min(piece.length, end - pieceStart),
			),
		);
	}
	return out.join("");
}
