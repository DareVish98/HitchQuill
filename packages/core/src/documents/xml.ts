/**
 * A small, tolerant XML tokenizer for Office files.
 *
 * It scans with `indexOf`, never backtracks, and never expands anything beyond
 * the five predefined entities and numeric character references. A DOCTYPE
 * (and everything inside it) is skipped, so entity declarations and external
 * references are never read, let alone followed.
 */

const MAX_DEPTH = 256;
const ENTITY = /&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g;

const NAMED: Record<string, string> = {
	lt: "<",
	gt: ">",
	amp: "&",
	quot: '"',
	apos: "'",
};

/** Text with the five XML entities and numeric references decoded. */
export function decodeEntities(text: string): string {
	if (!text.includes("&")) return text;
	return text.replace(ENTITY, (whole, body: string) => {
		if (body[0] !== "#") return NAMED[body] ?? whole;
		const code =
			body[1] === "x"
				? Number.parseInt(body.slice(2), 16)
				: Number(body.slice(1));
		return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
			? String.fromCodePoint(code)
			: "";
	});
}

/** The part of a name after any `prefix:`. */
export function localName(name: string): string {
	const colon = name.indexOf(":");
	return colon < 0 ? name : name.slice(colon + 1);
}

export type Attributes = Record<string, string>;

export type XmlHandlers = {
	/** `name` and attribute names are local (prefix removed). */
	open?: (name: string, attributes: Attributes, selfClosing: boolean) => void;
	close?: (name: string) => void;
	text?: (text: string) => void;
};

const NAME_END = /[\s/>]/;

/** Reads `name="value"` pairs from the inside of a start tag. */
function readAttributes(source: string): Attributes {
	const attributes: Attributes = {};
	let index = 0;
	const length = source.length;
	while (index < length) {
		while (index < length && /\s/.test(source[index] ?? "")) index++;
		const equals = source.indexOf("=", index);
		if (equals < 0) break;
		const name = source.slice(index, equals).trim();
		let quote = equals + 1;
		while (quote < length && /\s/.test(source[quote] ?? "")) quote++;
		const mark = source[quote];
		if (mark !== '"' && mark !== "'") break;
		const end = source.indexOf(mark, quote + 1);
		if (end < 0) break;
		if (name) {
			const value = decodeEntities(source.slice(quote + 1, end));
			attributes[localName(name)] = value;
			// Keep a prefixed name too: `r:id` and `id` are different attributes.
			if (name.includes(":")) attributes[name] = value;
		}
		index = end + 1;
	}
	return attributes;
}

/** Index of the `>` that ends a tag, skipping quoted attribute values. */
function tagEnd(xml: string, from: number): number {
	let quote = "";
	for (let index = from; index < xml.length; index++) {
		const char = xml[index];
		if (quote) {
			if (char === quote) quote = "";
		} else if (char === '"' || char === "'") quote = char;
		else if (char === ">") return index;
	}
	return -1;
}

/** Skips a DOCTYPE, including an internal subset in square brackets. */
function skipDoctype(xml: string, from: number): number {
	let depth = 0;
	for (let index = from; index < xml.length; index++) {
		const char = xml[index];
		if (char === "[") depth++;
		else if (char === "]") depth = Math.max(0, depth - 1);
		else if (char === ">" && depth === 0) return index + 1;
	}
	return xml.length;
}

/** Walks `xml`, calling the handlers for each tag and run of text. */
export function tokenize(xml: string, handlers: XmlHandlers): void {
	const length = xml.length;
	let index = 0;
	let depth = 0;
	while (index < length) {
		const lt = xml.indexOf("<", index);
		const textEnd = lt < 0 ? length : lt;
		if (textEnd > index && handlers.text)
			handlers.text(decodeEntities(xml.slice(index, textEnd)));
		if (lt < 0) return;
		if (xml.startsWith("<!--", lt)) {
			const end = xml.indexOf("-->", lt + 4);
			index = end < 0 ? length : end + 3;
		} else if (xml.startsWith("<![CDATA[", lt)) {
			const end = xml.indexOf("]]>", lt + 9);
			const stop = end < 0 ? length : end;
			if (handlers.text) handlers.text(xml.slice(lt + 9, stop));
			index = end < 0 ? length : end + 3;
		} else if (xml.startsWith("<?", lt)) {
			const end = xml.indexOf("?>", lt + 2);
			index = end < 0 ? length : end + 2;
		} else if (xml.startsWith("<!", lt)) {
			index = skipDoctype(xml, lt + 2);
		} else if (xml[lt + 1] === "/") {
			const end = xml.indexOf(">", lt + 2);
			if (end < 0) return;
			depth = Math.max(0, depth - 1);
			handlers.close?.(localName(xml.slice(lt + 2, end).trim()));
			index = end + 1;
		} else {
			const end = tagEnd(xml, lt + 1);
			if (end < 0) return;
			const inner = xml.slice(lt + 1, end);
			const selfClosing = inner.endsWith("/");
			const body = selfClosing ? inner.slice(0, -1) : inner;
			let nameEnd = 0;
			while (nameEnd < body.length && !NAME_END.test(body[nameEnd] ?? ""))
				nameEnd++;
			const name = localName(body.slice(0, nameEnd));
			if (++depth > MAX_DEPTH)
				throw new Error("the document is nested too deeply to read");
			handlers.open?.(name, readAttributes(body.slice(nameEnd)), selfClosing);
			if (selfClosing) {
				depth--;
				handlers.close?.(name);
			}
			index = end + 1;
		}
	}
}

/** A parsed element: local name, attributes, and children (elements or text). */
export type XmlNode = {
	name: string;
	attributes: Attributes;
	children: Array<XmlNode | string>;
};

/** What a tree may hold: a part this large is refused, not read. */
export type TreeLimits = { maxChars: number; maxNodes: number };
export const DEFAULT_TREE_LIMITS: TreeLimits = {
	maxChars: 40 * 1024 * 1024,
	maxNodes: 1_500_000,
};
/** For the small side parts (styles, numbering, comments, notes). */
export const SIDE_PART_LIMITS: TreeLimits = {
	maxChars: 8 * 1024 * 1024,
	maxNodes: 300_000,
};

export class PartTooLarge extends Error {
	constructor() {
		super("this part of the document is too large to read");
	}
}

/** The element tree of a small document (never use this on a huge sheet). */
export function parseTree(
	xml: string,
	limits: TreeLimits = DEFAULT_TREE_LIMITS,
): XmlNode {
	if (xml.length > limits.maxChars) throw new PartTooLarge();
	const root: XmlNode = { name: "#document", attributes: {}, children: [] };
	const stack: XmlNode[] = [root];
	let nodes = 0;
	tokenize(xml, {
		open(name, attributes) {
			if (++nodes > limits.maxNodes) throw new PartTooLarge();
			const node: XmlNode = { name, attributes, children: [] };
			stack.at(-1)?.children.push(node);
			stack.push(node);
		},
		close() {
			if (stack.length > 1) stack.pop();
		},
		text(text) {
			stack.at(-1)?.children.push(text);
		},
	});
	return root;
}

/** The tree of an optional side part, or undefined when it is too large (the
 * rest of the file is still read without it). */
export function sideTree(xml: string): XmlNode | undefined {
	try {
		return parseTree(xml, SIDE_PART_LIMITS);
	} catch (error) {
		if (error instanceof PartTooLarge) return undefined;
		throw error;
	}
}

/** Child elements, optionally only those with one of the given names. */
export function elements(node: XmlNode, ...names: string[]): XmlNode[] {
	return node.children.filter(
		(child): child is XmlNode =>
			typeof child !== "string" &&
			(!names.length || names.includes(child.name)),
	);
}

/** The first direct child element with this name. */
export function child(
	node: XmlNode | undefined,
	name: string,
): XmlNode | undefined {
	if (!node) return undefined;
	for (const candidate of node.children)
		if (typeof candidate !== "string" && candidate.name === name)
			return candidate;
	return undefined;
}

/** Follows direct children by name: path(sp, "nvSpPr", "nvPr", "ph"). */
export function path(
	node: XmlNode | undefined,
	...names: string[]
): XmlNode | undefined {
	let current = node;
	for (const name of names) current = child(current, name);
	return current;
}

/** The document's root element (the first element under the document node). */
export function rootElement(tree: XmlNode): XmlNode | undefined {
	return tree.children.find((c): c is XmlNode => typeof c !== "string");
}

/** The first descendant (depth first) with this name. */
export function find(
	node: XmlNode,
	name: string,
	limit = 50_000,
): XmlNode | undefined {
	let seen = 0;
	const visit = (current: XmlNode): XmlNode | undefined => {
		for (const child of current.children) {
			if (typeof child === "string") continue;
			if (++seen > limit) return undefined;
			if (child.name === name) return child;
			const inner = visit(child);
			if (inner) return inner;
		}
		return undefined;
	};
	return visit(node);
}

/** All the text inside a node, concatenated in order. */
export function textOf(node: XmlNode): string {
	let text = "";
	for (const child of node.children)
		text += typeof child === "string" ? child : textOf(child);
	return text;
}
