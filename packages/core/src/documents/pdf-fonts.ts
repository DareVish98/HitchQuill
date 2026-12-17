import { estimateAdvance } from "./pdf-layout.js";
import {
	type Document,
	decodeStream,
	dictOf,
	isName,
	isRef,
	type PdfValue,
	resolve,
} from "./pdf-parser.js";
import { glyphToUnicode } from "./pdf-truetype.js";

/* ---------- fonts ---------- */

export type Font = {
	/** Character code → text, from a ToUnicode map or an Encoding. */
	map?: Map<number, string>;
	codeBytes: number;
	/** False when codes cannot be turned into text (a CID font with no map). */
	readable: boolean;
	/** A code's advance in thousandths of the font size, when the font says. */
	width?: (code: number) => number | undefined;
};

export const CP1252: Record<number, string> = {
	128: "€",
	130: "‚",
	131: "ƒ",
	132: "„",
	133: "…",
	134: "†",
	135: "‡",
	136: "ˆ",
	137: "‰",
	138: "Š",
	139: "‹",
	140: "Œ",
	142: "Ž",
	145: "‘",
	146: "’",
	147: "“",
	148: "”",
	149: "•",
	150: "–",
	151: "—",
	152: "˜",
	153: "™",
	154: "š",
	155: "›",
	156: "œ",
	158: "ž",
	159: "Ÿ",
};

export const GLYPH_NAMES: Record<string, string> = {
	space: " ",
	hyphen: "-",
	bullet: "•",
	endash: "–",
	emdash: "—",
	quotesingle: "'",
	quoteright: "’",
	quoteleft: "‘",
	quotedblleft: "“",
	quotedblright: "”",
	ellipsis: "…",
	period: ".",
	comma: ",",
	colon: ":",
	semicolon: ";",
	parenleft: "(",
	parenright: ")",
	slash: "/",
	percent: "%",
	ampersand: "&",
	fi: "fi",
	fl: "fl",
};

export function glyphText(name: string): string | undefined {
	if (name.length === 1) return name;
	const unicode = /^uni([0-9A-Fa-f]{4})$/.exec(name);
	if (unicode?.[1]) return String.fromCharCode(Number.parseInt(unicode[1], 16));
	return GLYPH_NAMES[name];
}

/** Decodes UTF-16BE bytes (a ToUnicode destination) to text. */
export function utf16be(bytes: Buffer): string {
	let text = "";
	for (let at = 0; at + 1 < bytes.length; at += 2)
		text += String.fromCharCode(bytes.readUInt16BE(at));
	return text;
}

/** Reads the hex strings `<...>` and `[...]` groups of a CMap section. */
export function cmapTokens(section: string): Array<string | string[]> {
	const tokens: Array<string | string[]> = [];
	let at = 0;
	while (at < section.length) {
		const open = section.indexOf("<", at);
		const bracket = section.indexOf("[", at);
		if (bracket >= 0 && (open < 0 || bracket < open)) {
			const close = section.indexOf("]", bracket);
			if (close < 0) break;
			tokens.push(
				[
					...section.slice(bracket + 1, close).matchAll(/<([0-9a-fA-F\s]*)>/g),
				].map((m) => (m[1] ?? "").replace(/\s/g, "")),
			);
			at = close + 1;
		} else if (open >= 0) {
			const close = section.indexOf(">", open);
			if (close < 0) break;
			tokens.push(section.slice(open + 1, close).replace(/\s/g, ""));
			at = close + 1;
		} else break;
	}
	return tokens;
}

/** A ToUnicode CMap: code → text, and how many bytes a code takes. */
export function parseToUnicode(cmap: string): {
	map: Map<number, string>;
	codeBytes: number;
} {
	const map = new Map<number, string>();
	let codeBytes = 0;
	const sections = (begin: string, end: string): string[] => {
		const found: string[] = [];
		let at = cmap.indexOf(begin);
		while (at >= 0) {
			const stop = cmap.indexOf(end, at);
			if (stop < 0) break;
			found.push(cmap.slice(at + begin.length, stop));
			at = cmap.indexOf(begin, stop);
		}
		return found;
	};
	for (const section of sections("begincodespacerange", "endcodespacerange")) {
		const [first] = cmapTokens(section);
		if (typeof first === "string" && first.length)
			codeBytes = Math.max(codeBytes, first.length / 2);
	}
	// A map is a few thousand entries at most. Cap the entries and the codes
	// expanded from ranges, so a few kilobytes of ranges cannot become millions
	// of map entries (and gigabytes) or minutes of work.
	let expanded = 0;
	const room = () => map.size < MAX_CMAP_ENTRIES && expanded < MAX_CMAP_CODES;
	for (const section of sections("beginbfchar", "endbfchar")) {
		const tokens = cmapTokens(section);
		for (let index = 0; index + 1 < tokens.length && room(); index += 2) {
			expanded++;
			const code = tokens[index];
			const target = tokens[index + 1];
			if (typeof code === "string" && typeof target === "string")
				map.set(
					Number.parseInt(code, 16),
					utf16be(
						Buffer.from(
							target.padEnd(Math.ceil(target.length / 4) * 4, "0"),
							"hex",
						),
					),
				);
		}
	}
	for (const section of sections("beginbfrange", "endbfrange")) {
		const tokens = cmapTokens(section);
		for (let index = 0; index + 2 < tokens.length && room(); index += 3) {
			const low = tokens[index];
			const high = tokens[index + 1];
			const target = tokens[index + 2];
			if (
				typeof low !== "string" ||
				typeof high !== "string" ||
				target === undefined
			)
				continue;
			const from = Number.parseInt(low, 16);
			const to = Math.min(Number.parseInt(high, 16), from + 65_535);
			if (Array.isArray(target)) {
				for (let code = from; code <= to && room(); code++) {
					expanded++;
					const hex = target[code - from];
					if (hex)
						map.set(
							code,
							utf16be(
								Buffer.from(
									hex.padEnd(Math.ceil(hex.length / 4) * 4, "0"),
									"hex",
								),
							),
						);
				}
			} else {
				const base = Buffer.from(
					target.padEnd(Math.ceil(target.length / 4) * 4, "0"),
					"hex",
				);
				if (base.length < 2) continue;
				const start = base.readUInt16BE(base.length - 2);
				const prefix = utf16be(base.subarray(0, base.length - 2));
				for (let code = from; code <= to && room(); code++) {
					expanded++;
					map.set(
						code,
						prefix + String.fromCharCode((start + (code - from)) & 0xffff),
					);
				}
			}
		}
	}
	return { map, codeBytes: codeBytes || 2 };
}

/** Entries and range codes a ToUnicode map may expand to. */
const MAX_CMAP_ENTRIES = 200_000;
const MAX_CMAP_CODES = 1_000_000;

const numberOf = (value: PdfValue | undefined): number | undefined =>
	typeof value === "number" ? value : undefined;

/** Glyph widths from /Widths (simple fonts) or /W and /DW (CID fonts). */
function widthTable(
	doc: Document,
	dict: Record<string, PdfValue>,
	cid: boolean,
): (code: number) => number | undefined {
	if (cid) {
		const descendants = resolve(doc, dict.DescendantFonts);
		const first = Array.isArray(descendants)
			? dictOf(doc, descendants[0])
			: undefined;
		const fallback = numberOf(first?.DW) ?? 1000;
		const widths = new Map<number, number>();
		const list = resolve(doc, first?.W);
		if (Array.isArray(list)) {
			for (let at = 0; at < list.length && widths.size < 200_000; ) {
				const start = numberOf(list[at]);
				const next = resolve(doc, list[at + 1]);
				if (start === undefined) break;
				if (Array.isArray(next)) {
					next.forEach((entry, offset) => {
						const width = numberOf(resolve(doc, entry));
						if (width !== undefined) widths.set(start + offset, width);
					});
					at += 2;
				} else {
					const end = numberOf(next);
					const width = numberOf(resolve(doc, list[at + 2]));
					if (end !== undefined && width !== undefined)
						for (
							let code = start;
							code <= Math.min(end, start + 70_000);
							code++
						)
							widths.set(code, width);
					at += 3;
				}
			}
		}
		return (code) => widths.get(code) ?? fallback;
	}
	const first = numberOf(dict.FirstChar);
	const list = resolve(doc, dict.Widths);
	const descriptor = dictOf(doc, dict.FontDescriptor);
	const missing = numberOf(descriptor?.MissingWidth);
	return (code) => {
		if (first !== undefined && Array.isArray(list)) {
			const width = numberOf(resolve(doc, list[code - first]));
			if (width !== undefined && width > 0) return width;
		}
		return missing && missing > 0 ? missing : undefined;
	};
}

/**
 * A CID font with no /ToUnicode but an embedded TrueType program: codes are
 * CIDs (Identity-H), CIDs reach glyphs through /CIDToGIDMap, and the font's
 * cmap names the character of each glyph.
 */
function truetypeMap(
	doc: Document,
	dict: Record<string, PdfValue>,
): Map<number, string> | undefined {
	const encoding = resolve(doc, dict.Encoding);
	if (!isName(encoding) || !encoding.name.startsWith("Identity"))
		return undefined;
	const descendants = resolve(doc, dict.DescendantFonts);
	const descendant = dictOf(
		doc,
		Array.isArray(descendants) ? descendants[0] : descendants,
	);
	if (!descendant) return undefined;
	const subtype = resolve(doc, descendant.Subtype);
	if (!isName(subtype) || subtype.name !== "CIDFontType2") return undefined;
	const descriptor = dictOf(doc, descendant.FontDescriptor);
	const file = descriptor?.FontFile2;
	if (!isRef(file)) return undefined;
	const program = decodeStream(doc.objects.get(file.ref), doc);
	if (!program) return undefined;
	const glyphs = glyphToUnicode(program);
	if (!glyphs) return undefined;
	const toGlyph = resolve(doc, descendant.CIDToGIDMap);
	if (isRef(descendant.CIDToGIDMap) || (toGlyph && !isName(toGlyph))) {
		const table = decodeStream(
			doc.objects.get(
				isRef(descendant.CIDToGIDMap) ? descendant.CIDToGIDMap.ref : -1,
			),
			doc,
		);
		if (table) {
			const map = new Map<number, string>();
			for (let cid = 0; cid * 2 + 2 <= table.length; cid++) {
				const text = glyphs.get(table.readUInt16BE(cid * 2));
				if (text !== undefined) map.set(cid, text);
			}
			return map.size ? map : undefined;
		}
	}
	return glyphs;
}

export function loadFont(doc: Document, value: PdfValue | undefined): Font {
	const dict = dictOf(doc, value);
	if (!dict) return { codeBytes: 1, readable: true };
	const subtype = isName(dict.Subtype) ? dict.Subtype.name : "";
	const cid = subtype === "Type0";
	const width = widthTable(doc, dict, cid);
	const unicode = decodeStream(
		doc.objects.get(isRef(dict.ToUnicode) ? dict.ToUnicode.ref : -1),
		doc,
	);
	if (unicode) {
		const parsed = parseToUnicode(unicode.toString("latin1"));
		return {
			map: parsed.map,
			codeBytes: cid ? parsed.codeBytes : 1,
			readable: true,
			width,
		};
	}
	if (cid) {
		const recovered = truetypeMap(doc, dict);
		if (recovered)
			return { map: recovered, codeBytes: 2, readable: true, width };
		return { codeBytes: 2, readable: false, width };
	}
	// A simple font: Latin-1/WinAnsi, with any /Differences glyph names applied.
	const map = new Map<number, string>();
	const encoding = dictOf(doc, dict.Encoding);
	const differences = encoding ? resolve(doc, encoding.Differences) : undefined;
	if (Array.isArray(differences)) {
		let code = 0;
		for (const item of differences) {
			if (typeof item === "number") code = item;
			else if (isName(item)) {
				const text = glyphText(item.name);
				if (text !== undefined) map.set(code, text);
				code++;
			}
		}
	}
	return {
		map: map.size ? map : undefined,
		codeBytes: 1,
		readable: true,
		width,
	};
}

export type Glyph = {
	code: number;
	text: string;
	/** Advance in thousandths of the font size. */
	advance: number;
};

/** A string's codes as glyphs: the text each shows and how far it advances. */
export function decodeGlyphs(
	font: Font | undefined,
	bytes: Buffer,
): { glyphs: Glyph[]; lost: boolean } {
	const active: Font = font ?? { codeBytes: 1, readable: true };
	const glyphs: Glyph[] = [];
	for (
		let at = 0;
		at + active.codeBytes <= bytes.length;
		at += active.codeBytes
	) {
		const code =
			active.codeBytes === 2 ? bytes.readUInt16BE(at) : (bytes[at] as number);
		let text = active.map?.get(code);
		if (text === undefined && active.readable && active.codeBytes === 1) {
			if (code >= 0x80 && code <= 0x9f) text = CP1252[code] ?? "";
			else if (code >= 0x20 || code === 9) text = String.fromCharCode(code);
		}
		const shown = active.readable ? (text ?? "") : "";
		glyphs.push({
			code,
			text: shown,
			advance: active.width?.(code) ?? estimateAdvance(shown || "n"),
		});
	}
	return { glyphs, lost: !active.readable && bytes.length > 0 };
}

/** A string's bytes as text, through the current font. */
export function decodeText(
	font: Font | undefined,
	bytes: Buffer,
): { text: string; lost: boolean } {
	const active = font ?? { codeBytes: 1, readable: true };
	if (!active.readable) return { text: "", lost: bytes.length > 0 };
	let text = "";
	for (
		let at = 0;
		at + active.codeBytes <= bytes.length;
		at += active.codeBytes
	) {
		const code =
			active.codeBytes === 2 ? bytes.readUInt16BE(at) : (bytes[at] as number);
		const mapped = active.map?.get(code);
		if (mapped !== undefined) text += mapped;
		else if (active.codeBytes === 2) text += "";
		else if (code >= 0x80 && code <= 0x9f) text += CP1252[code] ?? "";
		else if (code >= 0x20 || code === 9) text += String.fromCharCode(code);
	}
	return { text, lost: false };
}
