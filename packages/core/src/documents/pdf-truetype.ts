/**
 * Glyph → Unicode from an embedded TrueType font's `cmap` table, for CID
 * fonts that carry no /ToUnicode. The cmap says which character each glyph
 * draws; inverting it recovers the text. Formats 4 and 12 are read.
 */

const MAX_SUBTABLES = 64;

type Reader = { data: Buffer };

const u16 = (r: Reader, at: number) =>
	at >= 0 && at + 2 <= r.data.length ? r.data.readUInt16BE(at) : 0;
const u32 = (r: Reader, at: number) =>
	at >= 0 && at + 4 <= r.data.length ? r.data.readUInt32BE(at) : 0;

/** Offset of a table in an sfnt file (the first font of a collection). */
function findTable(
	r: Reader,
	tag: string,
): { at: number; length: number } | undefined {
	let base = 0;
	if (r.data.subarray(0, 4).toString("latin1") === "ttcf") base = u32(r, 12);
	const count = u16(r, base + 4);
	for (let i = 0; i < Math.min(count, 64); i++) {
		const entry = base + 12 + i * 16;
		if (r.data.subarray(entry, entry + 4).toString("latin1") === tag)
			return { at: u32(r, entry + 8), length: u32(r, entry + 12) };
	}
	return undefined;
}

/** Code points a font's cmap may contribute: a real one has tens of thousands. */
const MAX_PAIRS = 200_000;

/** [code point, glyph] pairs of a format 4 subtable. */
function format4(r: Reader, at: number, pairs: Map<number, number>): void {
	const segments = u16(r, at + 6) / 2;
	const ends = at + 14;
	const starts = ends + segments * 2 + 2;
	const deltas = starts + segments * 2;
	const offsets = deltas + segments * 2;
	for (let s = 0; s < Math.min(segments, 20_000); s++) {
		const end = u16(r, ends + s * 2);
		const start = u16(r, starts + s * 2);
		const delta = u16(r, deltas + s * 2);
		const rangeOffset = u16(r, offsets + s * 2);
		if (start > end || start === 0xffff) continue;
		for (let code = start; code <= end; code++) {
			if (pairs.size >= MAX_PAIRS) return;
			let glyph: number;
			if (rangeOffset === 0) glyph = (code + delta) & 0xffff;
			else {
				const place = offsets + s * 2 + rangeOffset + (code - start) * 2;
				glyph = u16(r, place);
				if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
			}
			if (glyph !== 0 && !pairs.has(code)) pairs.set(code, glyph);
		}
	}
}

function format12(r: Reader, at: number, pairs: Map<number, number>): void {
	const groups = u32(r, at + 12);
	for (let g = 0; g < Math.min(groups, 100_000); g++) {
		const entry = at + 16 + g * 12;
		const start = u32(r, entry);
		const end = Math.min(u32(r, entry + 4), start + 0x10000);
		const glyph = u32(r, entry + 8);
		for (let code = start; code <= end; code++) {
			if (pairs.size >= MAX_PAIRS) return;
			if (!pairs.has(code)) pairs.set(code, glyph + (code - start));
		}
	}
}

/**
 * Glyph id → text for a font file, or undefined when it has no usable
 * Unicode cmap (or is not TrueType-flavoured).
 */
export function glyphToUnicode(font: Buffer): Map<number, string> | undefined {
	const r: Reader = { data: font };
	const cmap = findTable(r, "cmap");
	if (!cmap) return undefined;
	const count = Math.min(u16(r, cmap.at + 2), MAX_SUBTABLES);
	const pairs = new Map<number, number>();
	for (let i = 0; i < count; i++) {
		const record = cmap.at + 4 + i * 8;
		const platform = u16(r, record);
		const encoding = u16(r, record + 2);
		const unicode =
			platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
		if (!unicode) continue;
		const at = cmap.at + u32(r, record + 4);
		const format = u16(r, at);
		if (format === 4) format4(r, at, pairs);
		else if (format === 12) format12(r, at, pairs);
	}
	const text = new Map<number, string>();
	// Lowest code point first, so a glyph shared by a space and a no-break
	// space reads as the ordinary one.
	for (const [code, glyph] of [...pairs].sort((a, b) => a[0] - b[0])) {
		if (code >= 0xd800 && code <= 0xdfff) continue;
		if (code < 0x20 || code > 0x10ffff) continue;
		if (!text.has(glyph)) text.set(glyph, String.fromCodePoint(code));
	}
	return text.size ? text : undefined;
}
