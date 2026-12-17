/**
 * A YAML reader for configuration-style files, written to read what people
 * actually have: block mappings and sequences; plain, quoted and block (| >)
 * scalars, including ones that continue over several lines; flow lists and maps
 * (also over several lines); comments; several documents in one file; anchors
 * and aliases with `<<` merge keys; tags (`!Ref`, `!reference`, `!!str`); and
 * complex (`? `) keys.
 *
 * Values follow the YAML 1.2 core schema (true/false/null, decimal, 0x and 0o
 * integers, floats, .inf/.nan); `yes`/`no`/`on`/`off` stay text. A repeated key
 * keeps its last value. It reads; it does not write or round-trip.
 *
 * What is still refused raises `YamlUnsupported` with the line, so the caller
 * can fall back to reading the file as text: tab indentation, an alias to an
 * anchor that was never defined, and structure it cannot make sense of.
 */
export class YamlUnsupported extends Error {}

type Line = {
	indent: number;
	text: string;
	raw: string;
	number: number;
	/** The line is indented with a tab, which is fine inside a scalar only. */
	tab?: boolean;
};
type Props = { anchor?: string; tag?: string; text: string };

function fail(line: number, what: string): never {
	throw new YamlUnsupported(`line ${line}: ${what}`);
}

// ---------------------------------------------------------------- scalars

/** A "#" starts a comment only outside quotes and after whitespace (or at the start). */
function stripComment(text: string): string {
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i] ?? "";
		if (quote) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) {
				if (quote === "'" && text[i + 1] === "'") i++;
				else quote = "";
			}
		} else if (c === '"' || c === "'") {
			if (i === 0 || /[\s[{,:-]/.test(text[i - 1] ?? " ")) quote = c;
		} else if (c === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) {
			return text.slice(0, i);
		}
	}
	return text;
}

const ESCAPES: Record<string, string> = {
	"0": "\0",
	a: "\u0007",
	b: "\b",
	t: "\t",
	"\t": "\t",
	n: "\n",
	v: "\v",
	f: "\f",
	r: "\r",
	e: "\u001b",
	" ": " ",
	'"': '"',
	"/": "/",
	"\\": "\\",
	N: "\u0085",
	_: " ",
	L: " ",
	P: " ",
};

/** The text of a double-quoted scalar (without its quotes), escapes resolved. */
function unescapeDouble(body: string, line: number): string {
	let out = "";
	for (let i = 0; i < body.length; i++) {
		const c = body[i] ?? "";
		if (c !== "\\") {
			out += c;
			continue;
		}
		const next = body[++i] ?? "";
		if (next === "\n") {
			// An escaped line break joins the lines with nothing between them.
			while (body[i + 1] === " " || body[i + 1] === "\t") i++;
			continue;
		}
		if (next in ESCAPES) out += ESCAPES[next];
		else if (next === "x" || next === "u" || next === "U") {
			const length = next === "x" ? 2 : next === "u" ? 4 : 8;
			const hex = body.slice(i + 1, i + 1 + length);
			if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== length)
				fail(line, "a bad escape in a double-quoted string");
			const code = Number.parseInt(hex, 16);
			if (code > 0x10ffff)
				fail(
					line,
					"an escape that is not a character in a double-quoted string",
				);
			out += String.fromCodePoint(code);
			i += length;
		} else fail(line, `an unknown escape \\${next} in a double-quoted string`);
	}
	return out;
}

/** Folds the lines of a multi-line quoted scalar: a line break becomes a space,
 * and a blank line becomes a line break. A trailing backslash (double quotes)
 * keeps its break so the escape pass can drop it. */
function foldLines(body: string, escapes: boolean): string {
	if (!body.includes("\n")) return body;
	const parts = body.split("\n");
	let out = parts[0]?.replace(/[ \t]+$/, "") ?? "";
	let blank = 0;
	for (let i = 1; i < parts.length; i++) {
		const text = (parts[i] ?? "").trim();
		if (text === "" && i < parts.length - 1) {
			blank++;
			continue;
		}
		if (escapes && out.endsWith("\\") && !out.endsWith("\\\\")) out += "\n";
		else out += blank ? "\n".repeat(blank) : " ";
		blank = 0;
		out += text;
	}
	return out;
}

function quotedValue(text: string, line: number): string {
	const quote = text[0];
	if (text.length < 2 || text.at(-1) !== quote)
		fail(line, "a quoted string that is not closed");
	const body = text.slice(1, -1);
	if (quote === "'") return foldLines(body.replace(/''/g, "'"), false);
	return unescapeDouble(
		body.includes("\n") ? foldLines(body, true) : body,
		line,
	);
}

function plainValue(text: string): unknown {
	if (text === "") return null;
	if (/^(~|null|Null|NULL)$/.test(text)) return null;
	if (/^(true|True|TRUE)$/.test(text)) return true;
	if (/^(false|False|FALSE)$/.test(text)) return false;
	if (/^[-+]?(0|[1-9][0-9]*)$/.test(text)) {
		const number = Number(text);
		// Beyond 2^53 a number cannot hold the digits; the text can.
		return Number.isSafeInteger(number) ? number : text;
	}
	if (
		/^[-+]?(\d+\.\d*|\.\d+|\d+)([eE][-+]?\d+)?$/.test(text) &&
		!/^[-+]?0\d/.test(text)
	)
		return Number(text);
	if (/^0x[0-9a-fA-F]+$/.test(text)) return Number.parseInt(text, 16);
	if (/^0o[0-7]+$/.test(text)) return Number.parseInt(text.slice(2), 8);
	if (/^[-+]?\.(inf|Inf|INF)$/.test(text))
		return text.startsWith("-") ? -Infinity : Infinity;
	if (/^\.(nan|NaN|NAN)$/.test(text)) return Number.NaN;
	return text;
}

/** A scalar's raw text (quoted or plain) as a value, the tag deciding the type. */
function scalarValue(
	raw: string,
	tag: string | undefined,
	line: number,
): unknown {
	const text = raw.trim();
	const quoted = text.startsWith('"') || text.startsWith("'");
	const inner = quoted ? String(quotedValue(text, line)) : text;
	if (tag === "!!str" || tag === "!<tag:yaml.org,2002:str>") return inner;
	if (tag === "!!int" || tag === "!!float") {
		const number = Number(inner.replace(/_/g, ""));
		return inner.trim() === "" || Number.isNaN(number) ? inner : number;
	}
	if (tag === "!!bool") return /^(true|True|TRUE|yes|Yes|on|On)$/.test(inner);
	if (tag === "!!null") return null;
	if (quoted) return inner;
	return plainValue(text);
}

/** `target[key] = value`, but a key named `__proto__` is an ordinary key. */
function setKey(
	target: Record<string, unknown>,
	key: string,
	value: unknown,
): void {
	if (key === "__proto__")
		Object.defineProperty(target, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	else target[key] = value;
}

/** How many nodes aliases may add to a document in total. */
const MAX_ALIAS_NODES = 2_000_000;
const MAX_NESTING = 200;

/**
 * Tracks what aliases expand to. Parsing an alias shares one object, which is
 * cheap, but everything that later walks the document sees the whole expanded
 * tree: a file of a few hundred bytes can nest ten-way aliases nine deep into a
 * billion nodes. Sizes are counted once per node, as if the aliases were
 * expanded, and a document that expands too far is refused.
 */
class AliasBudget {
	private readonly sizes = new WeakMap<object, number>();
	private used = 0;

	private size(value: unknown): number {
		if (value === null || typeof value !== "object") return 1;
		const known = this.sizes.get(value);
		if (known !== undefined) return known;
		let total = 1;
		const children = Array.isArray(value)
			? value
			: Object.values(value as Record<string, unknown>);
		for (const child of children) {
			total += this.size(child);
			if (total > 1e12) break;
		}
		this.sizes.set(value, total);
		return total;
	}

	use(value: unknown, line: number): void {
		this.used += this.size(value);
		if (this.used > MAX_ALIAS_NODES)
			fail(line, "aliases that expand into far too much data");
	}
}

function keyString(key: unknown): string {
	if (key !== null && typeof key === "object") return JSON.stringify(key);
	return String(key);
}

/** Merge-key semantics: keys written out always win; earlier sources win over later. */
function applyMerges(target: Record<string, unknown>, merges: unknown[]): void {
	const sources: Array<Record<string, unknown>> = [];
	// Several "<<" keys in one mapping (not valid YAML, but common): the later key
	// wins over the earlier, as in PyYAML; within a list, the earlier item wins.
	for (const merge of [...merges].reverse()) {
		for (const item of Array.isArray(merge) ? merge : [merge])
			if (item && typeof item === "object" && !Array.isArray(item))
				sources.push(item as Record<string, unknown>);
	}
	const set = new Set(Object.keys(target));
	for (const source of sources)
		for (const [key, value] of Object.entries(source))
			if (!set.has(key)) {
				setKey(target, key, value);
				set.add(key);
			}
}

// ------------------------------------------------------------------- flow

/** [a, b, {c: d}] and {a: 1, b: [x]}; line breaks are plain spaces. */
function parseFlow(
	text: string,
	line: number,
	anchors: Map<string, unknown>,
	aliases: AliasBudget,
): unknown {
	let i = 0;
	let nesting = 0;
	const skip = () => {
		while (/\s/.test(text[i] ?? "")) i++;
	};
	const token = (stops: string): string => {
		skip();
		const start = i;
		const c = text[i];
		if (c === '"' || c === "'") {
			i++;
			while (i < text.length && text[i] !== c) {
				if (text[i] === "\\" && c === '"') i += 2;
				else if (c === "'" && text[i] === "'" && text[i + 1] === "'") i += 2;
				else i++;
			}
			i++;
			return text.slice(start, i);
		}
		while (i < text.length && !stops.includes(text[i] ?? "")) {
			// "key:" ends a plain key; a colon inside a URL does not.
			if (
				text[i] === ":" &&
				stops.includes(":") &&
				/[\s,\]}]/.test(text[i + 1] ?? " ")
			)
				break;
			i++;
		}
		return text.slice(start, i).trim();
	};
	const node = (asKey = false): unknown => {
		skip();
		let anchor: string | undefined;
		let tag: string | undefined;
		for (;;) {
			if (text[i] === "&") {
				const end = /[\s,\]}]/.exec(text.slice(i + 1));
				anchor = text.slice(i + 1, end ? i + 1 + end.index : text.length);
				i += 1 + anchor.length;
				skip();
			} else if (text[i] === "!") {
				const end = /[\s,\]}]/.exec(text.slice(i));
				tag = text.slice(i, end ? i + end.index : text.length);
				i += tag.length;
				skip();
			} else break;
		}
		let value: unknown;
		const c = text[i];
		if ((c === "[" || c === "{") && ++nesting > MAX_NESTING)
			fail(line, "collections nested too deeply");
		if (c === "[") {
			i++;
			const out: unknown[] = [];
			skip();
			if (text[i] === "]") i++;
			else
				for (;;) {
					const item = node();
					skip();
					// "[a: 1]" is a one-entry map.
					if (text[i] === ":" && /[\s,\]}]/.test(text[i + 1] ?? " ")) {
						i++;
						out.push({ [keyString(item)]: node() });
						skip();
					} else out.push(item);
					if (text[i] === ",") {
						i++;
						skip();
						if (text[i] === "]") {
							i++;
							break;
						}
					} else if (text[i] === "]") {
						i++;
						break;
					} else fail(line, "a flow list that is not closed");
				}
			value = out;
			nesting--;
		} else if (c === "{") {
			i++;
			const out: Record<string, unknown> = {};
			const merges: unknown[] = [];
			skip();
			if (text[i] === "}") i++;
			else
				for (;;) {
					skip();
					const key = node(true);
					skip();
					let entry: unknown = null;
					if (text[i] === ":") {
						i++;
						skip();
						entry = text[i] === "," || text[i] === "}" ? null : node();
					}
					if (key === "<<") merges.push(entry);
					else setKey(out, keyString(key), entry);
					skip();
					if (text[i] === ",") {
						i++;
						skip();
						if (text[i] === "}") {
							i++;
							break;
						}
					} else if (text[i] === "}") {
						i++;
						break;
					} else fail(line, "a flow map that is not closed");
				}
			applyMerges(out, merges);
			value = out;
			nesting--;
		} else if (c === "*") {
			const name = token(",]}: ").slice(1);
			if (!anchors.has(name)) fail(line, `the alias *${name} has no anchor`);
			value = anchors.get(name);
			aliases.use(value, line);
		} else {
			value = scalarValue(token(asKey ? ",]}:" : ",]}"), tag, line);
		}
		if (anchor) anchors.set(anchor, value);
		return value;
	};
	const result = node();
	skip();
	if (i < text.length) fail(line, "extra text after a flow value");
	return result;
}

// ------------------------------------------------------------ block parser

/** The anchor and tag in front of a value, and what is left of the text. */
function takeProps(text: string): Props {
	let rest = text.trimStart();
	const props: Props = { text: rest };
	for (let n = 0; n < 3; n++) {
		const match = /^([&!])(\S*)\s*/.exec(rest);
		if (!match) break;
		if (match[1] === "&") props.anchor = match[2];
		else props.tag = `!${match[2]}`;
		rest = rest.slice(match[0].length);
	}
	props.text = rest;
	return props;
}

/** Splits "key: rest" at the first colon followed by a space or the end. */
function splitKey(text: string): { key: string; rest: string } | undefined {
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i] ?? "";
		if (quote) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) {
				if (quote === "'" && text[i + 1] === "'") i++;
				else quote = "";
			}
		} else if ((c === '"' || c === "'") && i === 0) quote = c;
		else if ((c === "[" || c === "{") && i === 0) return undefined;
		else if (
			c === ":" &&
			(i === text.length - 1 || /\s/.test(text[i + 1] ?? ""))
		) {
			return { key: text.slice(0, i).trim(), rest: text.slice(i + 1) };
		}
	}
	return undefined;
}

function keyValue(raw: string, line: number): string {
	const props = takeProps(raw);
	return keyString(scalarValue(props.text.trim(), props.tag, line));
}

/** The index of the quote that closes a quoted scalar starting at s[0], or -1. */
function closingQuote(s: string, from = 1): { end: number; next: number } {
	const quote = s[0];
	let i = from;
	for (; i < s.length; i++) {
		const c = s[i];
		if (c === "\\" && quote === '"') i++;
		else if (c === quote) {
			if (quote === "'" && s[i + 1] === "'") i++;
			else return { end: i, next: i };
		}
	}
	// Where to carry on when more text is added (a skipped character can have
	// been the line break that is about to be appended).
	return { end: -1, next: i };
}

class Parser {
	private pos = 0;
	private readonly anchors = new Map<string, unknown>();
	private readonly aliases = new AliasBudget();
	private depth = 0;

	constructor(private readonly lines: Line[]) {}

	parseDocument(): unknown {
		const first = this.significant();
		if (!first) return null;
		const result = this.parseBlock(first.indent);
		const rest = this.significant();
		if (rest) fail(rest.number, "unexpected content after the document");
		return result;
	}

	private significant(): Line | undefined {
		while (this.pos < this.lines.length && this.lines[this.pos]?.indent === -1)
			this.pos++;
		const line = this.lines[this.pos];
		if (line?.tab) fail(line.number, "tab indentation");
		return line;
	}

	private isDash(line: Line): boolean {
		return line.text.startsWith("- ") || line.text === "-";
	}

	/** `parentIndent` is the indent of the key or dash that owns this block: a
	 * lone scalar's continuation lines only have to be indented deeper than that. */
	private parseBlock(indent: number, parentIndent = indent - 1): unknown {
		const first = this.significant();
		if (!first || first.indent < indent) return null;
		if (++this.depth > MAX_NESTING)
			fail(first.number, "collections nested too deeply");
		try {
			if (this.isDash(first)) return this.parseSequence(first.indent);
			return this.parseMappingOrScalar(first.indent, parentIndent);
		} finally {
			this.depth--;
		}
	}

	/** A line that starts a mapping, or else a lone (possibly multi-line) scalar. */
	private parseMappingOrScalar(indent: number, parentIndent: number): unknown {
		const line = this.significant() as Line;
		const probe = takeProps(line.text).text;
		if (
			probe.startsWith("? ") ||
			probe === "?" ||
			splitKey(probe) !== undefined
		)
			return this.parseMapping(indent);
		return this.valueOf(line.text, parentIndent, line.number, true);
	}

	/** Reads the value that follows "key:" / "- " and consumes its lines. */
	private valueOf(
		rest: string,
		parentIndent: number,
		number: number,
		ownLine: boolean,
	): unknown {
		const props = takeProps(rest);
		const text = props.text.trim();
		const finish = (value: unknown) => {
			if (props.anchor) this.anchors.set(props.anchor, value);
			return value;
		};
		if (text === "") {
			this.pos++;
			const next = this.significant();
			if (
				next &&
				(next.indent > parentIndent ||
					(next.indent === parentIndent && this.isDash(next) && !ownLine))
			)
				return finish(this.parseBlock(next.indent, parentIndent));
			return finish(scalarValue("", props.tag, number));
		}
		if (text.startsWith("*") && !/\s/.test(text.slice(1))) {
			const name = text.slice(1);
			if (!this.anchors.has(name))
				fail(number, `the alias *${name} has no anchor`);
			this.pos++;
			const target = this.anchors.get(name);
			this.aliases.use(target, number);
			return target;
		}
		if (/^[|>][-+]?\d*[-+]?$/.test(text)) {
			this.pos++;
			return finish(this.blockScalar(text, parentIndent));
		}
		if (text.startsWith("[") || text.startsWith("{"))
			return finish(
				parseFlow(this.gatherFlow(text), number, this.anchors, this.aliases),
			);
		if (text.startsWith('"') || text.startsWith("'"))
			return finish(
				scalarValue(this.gatherQuoted(text, number), props.tag, number),
			);
		this.pos++;
		return finish(
			scalarValue(this.continuePlain(text, parentIndent), props.tag, number),
		);
	}

	/** Lines that continue a plain scalar (more indented than its key). */
	private continuePlain(first: string, parentIndent: number): string {
		let out = first;
		let blank = 0;
		let resume = this.pos;
		while (this.pos < this.lines.length) {
			const next = this.lines[this.pos] as Line;
			if (next.raw.trim() === "") {
				blank++;
				this.pos++;
				continue;
			}
			if (next.raw.trimStart().startsWith("#") || next.indent <= parentIndent)
				break;
			out += (blank ? "\n".repeat(blank) : " ") + next.text.trim();
			blank = 0;
			this.pos++;
			resume = this.pos;
		}
		// Blank lines after the last continuation belong to the structure.
		this.pos = resume;
		return out;
	}

	/** A flow collection that may run over several lines, as one string,
	 * ending where the brackets balance. */
	private gatherFlow(first: string): string {
		let text = first;
		let depth = 0;
		// A quote only opens a quoted value where a value can start (after a
		// bracket, comma or colon); in "don't" it is just an apostrophe.
		let previous = "";
		const count = (s: string) => {
			let quote = "";
			for (let i = 0; i < s.length; i++) {
				const c = s[i] ?? "";
				if (quote) {
					if (c === "\\" && quote === '"') i++;
					else if (c === quote) quote = "";
				} else if (
					(c === '"' || c === "'") &&
					(previous === "" || "[{,:".includes(previous))
				)
					quote = c;
				else if (c === "[" || c === "{") depth++;
				else if (c === "]" || c === "}") depth--;
				if (!quote && !/\s/.test(c)) previous = c;
			}
		};
		count(text);
		this.pos++;
		while (depth > 0 && this.pos < this.lines.length) {
			const next = this.lines[this.pos] as Line;
			this.pos++;
			if (next.indent === -1) continue;
			text += ` ${next.text.trim()}`;
			count(next.text);
		}
		if (depth > 0)
			fail(
				this.lines[this.pos - 1]?.number ?? 1,
				"a flow collection that is not closed",
			);
		return text;
	}

	/** A quoted scalar that may run over several lines. */
	private gatherQuoted(first: string, number: number): string {
		let text = first;
		this.pos++;
		// Each added line is scanned once, not the whole text again.
		let scan = closingQuote(text);
		let end = scan.end;
		while (end < 0 && this.pos < this.lines.length) {
			const next = this.lines[this.pos] as Line;
			text += `\n${next.raw.trim()}`;
			this.pos++;
			scan = closingQuote(text, scan.next);
			end = scan.end;
		}
		if (end < 0) fail(number, "a quoted string that is not closed");
		// Anything after the closing quote on the last line (a comment) is dropped.
		return text.slice(0, end + 1);
	}

	/** The text of a | or > block whose header line has been consumed. */
	private blockScalar(header: string, parentIndent: number): string {
		const chomp = header.includes("-")
			? "strip"
			: header.includes("+")
				? "keep"
				: "clip";
		const explicit = /\d/.exec(header)?.[0];
		const collected: string[] = [];
		let blockIndent = explicit
			? Math.max(parentIndent, 0) + Number(explicit)
			: -1;
		while (this.pos < this.lines.length) {
			const raw = (this.lines[this.pos] as Line).raw;
			const indent = raw.length - raw.trimStart().length;
			if (raw.trim() !== "" && indent <= parentIndent) break;
			if (raw.trim() !== "" && blockIndent < 0) blockIndent = indent;
			collected.push(raw);
			this.pos++;
		}
		// A line of only spaces is empty up to the block's indent; any spaces beyond
		// it are content. Empty lines at the end are not part of the text; they only
		// decide what "keep" adds.
		const body = collected.map((raw) =>
			raw.length > Math.max(0, blockIndent)
				? raw.slice(Math.max(0, blockIndent))
				: "",
		);
		let trailing = 0;
		while (body.length && body.at(-1) === "") {
			body.pop();
			trailing++;
		}
		// At the very end of the document the last empty "line" is only what is left
		// after the final line break (or nothing, when the text stops without one).
		const atEnd = this.pos >= this.lines.length;
		const finalBreak = atEnd ? trailing >= 1 : true;
		const blankLines = atEnd ? Math.max(0, trailing - 1) : trailing;
		let joined: string;
		if (header.startsWith(">")) {
			// Blank lines before the first text each stay as a line break.
			let first = 0;
			while (first < body.length && body[first] === "") first++;
			joined = "\n".repeat(first);
			for (let i = first; i < body.length; i++) {
				const line = body[i] ?? "";
				const previous = i > first ? (body[i - 1] ?? "") : "";
				if (i === first) joined += line;
				else if (line === "") joined += "\n";
				else if (previous === "" || /^\s/.test(line) || /^\s/.test(previous))
					joined += `${previous === "" ? "" : "\n"}${line}`;
				else joined += ` ${line}`;
			}
		} else joined = body.join("\n");
		if (chomp === "strip") return joined;
		if (chomp === "keep")
			return `${joined}${finalBreak ? "\n" : ""}${"\n".repeat(blankLines)}`;
		return joined && finalBreak ? `${joined}\n` : joined;
	}

	private parseMapping(indent: number): Record<string, unknown> {
		const out: Record<string, unknown> = {};
		const merges: unknown[] = [];
		for (;;) {
			const line = this.significant();
			if (!line || line.indent < indent) break;
			if (line.indent > indent) fail(line.number, "unexpected indentation");
			if (this.isDash(line)) break;
			if (line.text.startsWith("? ") || line.text === "?") {
				this.parseComplexEntry(indent, out);
				continue;
			}
			const pair = splitKey(line.text);
			if (!pair) fail(line.number, "expected a key: value pair");
			const key = keyValue(pair.key, line.number);
			const value = this.valueOf(pair.rest, indent, line.number, false);
			if (key === "<<") merges.push(value);
			else setKey(out, key, value);
		}
		applyMerges(out, merges);
		return out;
	}

	/** "? key" with its ": value" on the next line. */
	private parseComplexEntry(
		indent: number,
		out: Record<string, unknown>,
	): void {
		const line = this.significant() as Line;
		const after = line.text === "?" ? "" : line.text.slice(2);
		const keyNode = this.valueOf(after, indent, line.number, true);
		const next = this.significant();
		let value: unknown = null;
		if (
			next &&
			next.indent === indent &&
			(next.text === ":" || next.text.startsWith(": "))
		)
			value = this.valueOf(next.text.slice(1), indent, next.number, false);
		setKey(out, keyString(keyNode), value);
	}

	private parseSequence(indent: number): unknown[] {
		const out: unknown[] = [];
		for (;;) {
			const line = this.significant();
			if (!line || line.indent < indent) break;
			if (line.indent > indent) fail(line.number, "unexpected indentation");
			if (!this.isDash(line)) break;
			const after = line.text === "-" ? "" : line.text.slice(2);
			const props = takeProps(after);
			const body = props.text;
			const column = indent + 2 + (after.length - body.length);
			if (body === "" && !props.anchor && !props.tag) {
				this.pos++;
				const next = this.significant();
				out.push(
					next && next.indent > indent
						? this.parseBlock(next.indent, indent)
						: null,
				);
			} else if (body.startsWith("- ") || body === "-") {
				// "- - a": a sequence inside the item.
				this.lines[this.pos] = { ...line, indent: column, text: body };
				const value = this.parseSequence(column);
				if (props.anchor) this.anchors.set(props.anchor, value);
				out.push(value);
			} else if (!/^[|>*]/.test(body) && splitKey(body) !== undefined) {
				// "- key: value" starts a mapping whose later keys line up under "key".
				this.lines[this.pos] = { ...line, indent: column, text: body };
				const value = this.parseMapping(column);
				if (props.anchor) this.anchors.set(props.anchor, value);
				out.push(value);
			} else {
				out.push(this.valueOf(after, indent, line.number, true));
			}
		}
		return out;
	}
}

// ---------------------------------------------------------------- documents

function toLines(source: string, firstLine: number): Line[] {
	return source.split(/\r?\n/).map((full, n): Line => {
		const number = firstLine + n;
		if (full.trim() === "") return { indent: -1, text: "", raw: full, number };
		const trimmedStart = full.trimStart();
		const text = stripComment(trimmedStart).trimEnd();
		if (text === "") return { indent: -1, text: "", raw: full, number };
		const indent = full.length - trimmedStart.length;
		return {
			indent,
			text,
			raw: full,
			number,
			...(/^\t/.test(full) ? { tab: true } : {}),
		};
	});
}

const hasContent = (lines: string[]) =>
	lines.some((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));

/** Splits a file at its `---` and `...` markers. Text after a `--- ` marker on
 * the same line belongs to the document it starts. */
function splitDocuments(
	source: string,
): Array<{ text: string; firstLine: number; content: boolean }> {
	const lines = source.replace(/^﻿/, "").split(/\r?\n/);
	const documents: Array<{
		lines: string[];
		firstLine: number;
		marked: boolean;
	}> = [];
	let current = { lines: [] as string[], firstLine: 1, marked: false };
	for (let n = 0; n < lines.length; n++) {
		const line = lines[n] ?? "";
		if (/^%/.test(line) && !hasContent(current.lines) && !current.marked)
			continue;
		if (/^---(\s|$)/.test(line)) {
			if (current.marked || hasContent(current.lines)) {
				current.lines.push("");
				documents.push(current);
			}
			current = { lines: [], firstLine: n + 1, marked: true };
			const after = line.slice(3).trim();
			current.lines.push(after && !after.startsWith("#") ? after : "");
			continue;
		}
		if (/^\.\.\.(\s|$)/.test(line)) {
			current.lines.push("");
			documents.push(current);
			current = { lines: [], firstLine: n + 2, marked: false };
			continue;
		}
		current.lines.push(line);
	}
	if (current.marked || hasContent(current.lines)) documents.push(current);
	return documents.map((doc) => ({
		text: doc.lines.join("\n"),
		firstLine: doc.firstLine,
		content: hasContent(doc.lines),
	}));
}

/** Every document in a file, in order (none for a file with nothing in it). */
export function parseYamlDocuments(source: string): unknown[] {
	const documents = splitDocuments(source);
	if (documents.length === 1 && !documents[0]?.content) return [];
	try {
		return documents.map((doc) =>
			doc.content
				? new Parser(toLines(doc.text, doc.firstLine)).parseDocument()
				: null,
		);
	} catch (error) {
		// Very deep nesting can still overflow the stack before a limit is hit.
		if (error instanceof RangeError)
			throw new YamlUnsupported("the file is nested too deeply to read");
		throw error;
	}
}

/** The one document of a single-document file; null for an empty file. */
export function parseYaml(source: string): unknown {
	const documents = parseYamlDocuments(source);
	if (documents.length > 1)
		throw new YamlUnsupported(
			"this file has several documents; use parseYamlDocuments",
		);
	return documents[0] ?? null;
}
