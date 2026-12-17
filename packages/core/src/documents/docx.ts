import { count, oneLine, TextBudget } from "./render.js";
import { maxOf } from "./util.js";
import {
	child,
	elements,
	find,
	parseTree,
	path,
	rootElement,
	sideTree,
	textOf,
	type XmlNode,
} from "./xml.js";
import type { ZipArchive } from "./zip.js";

export type DocxOptions = { maxChars: number };

export type DocxResult = { text: string; truncated: boolean; notes: string[] };

const CELL_LIMIT = 300;
const ANCHOR_LIMIT = 200;
const MAX_XML_BYTES = 40 * 1024 * 1024;

type Numbering = {
	/** numId → abstract numbering id */
	nums: Map<string, string>;
	/** abstract id → level → numFmt (bullet, decimal, ...) */
	formats: Map<string, Map<string, string>>;
};

type Context = {
	styles: Map<string, string>;
	numbering: Numbering;
	counters: Map<string, number[]>;
	/** Comments whose range is open while text is read, and what they cover. */
	active: Set<string>;
	anchors: Map<string, string>;
	changes: { inserted: number; deleted: number };
};

/** Comment ranges tracked at once. */
const MAX_OPEN_RANGES = 100;

const valAttr = (node: XmlNode | undefined) => node?.attributes.val;

function readStyles(zip: ZipArchive): Map<string, string> {
	const styles = new Map<string, string>();
	const xml = zip.text("word/styles.xml");
	if (!xml) return styles;
	const tree = sideTree(xml);
	const root = tree && rootElement(tree);
	if (!root) return styles;
	for (const style of elements(root, "style")) {
		const id = style.attributes.styleId;
		const name = valAttr(child(style, "name"));
		if (id && name) styles.set(id, name);
	}
	return styles;
}

function readNumbering(zip: ZipArchive): Numbering {
	const numbering: Numbering = { nums: new Map(), formats: new Map() };
	const xml = zip.text("word/numbering.xml");
	if (!xml) return numbering;
	const tree = sideTree(xml);
	const container = tree && rootElement(tree);
	if (!container) return numbering;
	for (const abstract of elements(container, "abstractNum")) {
		const levels = new Map<string, string>();
		for (const level of elements(abstract, "lvl"))
			levels.set(
				level.attributes.ilvl ?? "0",
				valAttr(child(level, "numFmt")) ?? "decimal",
			);
		if (abstract.attributes.abstractNumId)
			numbering.formats.set(abstract.attributes.abstractNumId, levels);
	}
	for (const num of elements(container, "num")) {
		const abstractId = valAttr(child(num, "abstractNumId"));
		if (num.attributes.numId && abstractId)
			numbering.nums.set(num.attributes.numId, abstractId);
	}
	return numbering;
}

/** Adds text to every comment range currently open. */
function anchor(context: Context, text: string): void {
	for (const id of context.active) {
		const so_far = context.anchors.get(id) ?? "";
		if (so_far.length < ANCHOR_LIMIT) context.anchors.set(id, so_far + text);
	}
}

/** The text of a run: its text, tabs and line breaks (not deleted text). */
function runText(run: XmlNode): string {
	let text = "";
	for (const child of run.children) {
		if (typeof child === "string") continue;
		if (child.name === "t") text += textOf(child);
		else if (child.name === "tab") text += "\t";
		else if (child.name === "br" || child.name === "cr") text += "\n";
		else if (child.name === "noBreakHyphen") text += "-";
	}
	return text;
}

/** Inline content in order: runs, links, inserted text; not deleted text. */
function inlineText(node: XmlNode, context: Context): string {
	let text = "";
	for (const child of node.children) {
		if (typeof child === "string") continue;
		switch (child.name) {
			case "r": {
				const piece = runText(child);
				anchor(context, piece);
				text += piece;
				break;
			}
			case "commentRangeStart":
				// Ranges that are never closed would otherwise pile up and be
				// walked for every run that follows.
				if (child.attributes.id && context.active.size < MAX_OPEN_RANGES)
					context.active.add(child.attributes.id);
				break;
			case "commentRangeEnd":
				if (child.attributes.id) context.active.delete(child.attributes.id);
				break;
			case "del":
			case "moveFrom":
				context.changes.deleted++;
				break;
			case "ins":
			case "moveTo":
				context.changes.inserted++;
				text += inlineText(child, context);
				break;
			case "hyperlink":
			case "smartTag":
			case "fldSimple":
			case "sdt":
			case "sdtContent":
			case "customXml":
				text += inlineText(child, context);
				break;
			default:
		}
	}
	return text;
}

/* ---------- blocks ---------- */

type Block = { kind: "paragraph" | "list" | "table"; text: string };

function headingLevel(styleName: string | undefined): number {
	if (!styleName) return 0;
	if (/^title$/i.test(styleName)) return 1;
	const match = /^heading\s*(\d)$/i.exec(styleName);
	return match?.[1] ? Math.min(6, Number(match[1])) : 0;
}

function listMarker(
	paragraph: XmlNode,
	styleName: string | undefined,
	context: Context,
): { text: string; indent: number } | undefined {
	const numPr = path(paragraph, "pPr", "numPr");
	const numId = valAttr(child(numPr, "numId"));
	const level = valAttr(child(numPr, "ilvl")) ?? "0";
	if (numPr && numId && numId !== "0") {
		const abstractId = context.numbering.nums.get(numId);
		const format = abstractId
			? context.numbering.formats.get(abstractId)?.get(level)
			: undefined;
		const depth = Math.min(8, Math.max(0, Math.trunc(Number(level)) || 0));
		if (format === "bullet" || format === "none")
			return { text: "- ", indent: depth };
		const counters = context.counters.get(numId) ?? [];
		counters[depth] = (counters[depth] ?? 0) + 1;
		counters.length = depth + 1;
		context.counters.set(numId, counters);
		return { text: `${counters[depth]}. `, indent: depth };
	}
	if (styleName && /list bullet/i.test(styleName))
		return { text: "- ", indent: 0 };
	if (styleName && /list number/i.test(styleName))
		return { text: "1. ", indent: 0 };
	return undefined;
}

function paragraphBlock(
	paragraph: XmlNode,
	context: Context,
): Block | undefined {
	const styleId = valAttr(path(paragraph, "pPr", "pStyle"));
	const styleName = styleId
		? (context.styles.get(styleId) ?? styleId)
		: undefined;
	const text = inlineText(paragraph, context).replace(/[ \t]+$/g, "");
	const marker = listMarker(paragraph, styleName, context);
	if (!text.trim()) return undefined;
	const level = headingLevel(styleName);
	if (level)
		return { kind: "paragraph", text: `${"#".repeat(level)} ${text.trim()}` };
	if (marker)
		return {
			kind: "list",
			text: `${"  ".repeat(marker.indent)}${marker.text}${text.trim()}`,
		};
	return { kind: "paragraph", text: text.trim() };
}

/** Text of a table cell: its paragraphs (and any nested table, flattened). */
function cellText(cell: XmlNode, context: Context): string {
	const parts: string[] = [];
	for (const child of elements(cell, "p", "tbl")) {
		if (child.name === "p") {
			const text = inlineText(child, context).trim();
			if (text) parts.push(text);
		} else
			for (const row of elements(child, "tr"))
				parts.push(
					elements(row, "tc")
						.map((inner) => cellText(inner, context))
						.join(" | "),
				);
	}
	return oneLine(parts.join(" ⏎ "), CELL_LIMIT).replace(/\|/g, "\\|");
}

function tableBlock(table: XmlNode, context: Context): Block | undefined {
	const rows: string[][] = [];
	for (const row of elements(table, "tr")) {
		const cells: string[] = [];
		for (const cell of elements(row, "tc")) {
			const span = Number(valAttr(path(cell, "tcPr", "gridSpan")) ?? 1) || 1;
			cells.push(cellText(cell, context));
			for (let extra = 1; extra < Math.min(span, 50); extra++) cells.push("");
		}
		rows.push(cells);
	}
	if (!rows.length) return undefined;
	const width = maxOf(rows.map((row) => row.length));
	const line = (cells: string[]) =>
		`| ${[...cells, ...Array(width - cells.length).fill("")].join(" | ")} |`;
	const [head = [], ...rest] = rows;
	const lines = [line(head), line(Array(width).fill("---")), ...rest.map(line)];
	return { kind: "table", text: lines.join("\n") };
}

/** The document's blocks in order (paragraphs, list items, tables). */
function readBlocks(body: XmlNode, context: Context): Block[] {
	const blocks: Block[] = [];
	const visit = (node: XmlNode) => {
		for (const item of elements(node)) {
			if (item.name === "p") {
				const block = paragraphBlock(item, context);
				if (block) blocks.push(block);
			} else if (item.name === "tbl") {
				const block = tableBlock(item, context);
				if (block) blocks.push(block);
			} else if (item.name === "sdt") {
				const content = elements(item, "sdtContent")[0];
				if (content) visit(content);
			}
		}
	};
	visit(body);
	return blocks;
}

function readComments(zip: ZipArchive, context: Context): string[] {
	const xml = zip.text("word/comments.xml");
	if (!xml) return [];
	const tree = sideTree(xml);
	const root = tree && rootElement(tree);
	if (!root) return [];
	const lines: string[] = [];
	for (const comment of elements(root, "comment")) {
		const text = elements(comment, "p")
			.map((paragraph) =>
				inlineText(paragraph, { ...context, active: new Set() }).trim(),
			)
			.filter(Boolean)
			.join(" ");
		if (!text) continue;
		const id = comment.attributes.id ?? "";
		const on = context.anchors.get(id)?.trim();
		const when = comment.attributes.date?.slice(0, 10);
		const who = comment.attributes.author ?? "someone";
		lines.push(
			`- ${who}${when ? `, ${when}` : ""}: "${oneLine(text, 600)}"${on ? ` — on: "${oneLine(on, ANCHOR_LIMIT)}"` : ""}`,
		);
	}
	return lines;
}

export function readDocx(zip: ZipArchive, options: DocxOptions): DocxResult {
	const xml = zip.text("word/document.xml");
	if (xml === undefined)
		throw new Error(
			"this does not look like a Word document (no document body found)",
		);
	if (xml.length > MAX_XML_BYTES)
		throw new Error("this document is too large to read");
	const root = parseTree(xml);
	const body = find(root, "body");
	if (!body) throw new Error("this Word document has no body");
	const context: Context = {
		styles: readStyles(zip),
		numbering: readNumbering(zip),
		counters: new Map(),
		active: new Set(),
		anchors: new Map(),
		changes: { inserted: 0, deleted: 0 },
	};
	const blocks = readBlocks(body, context);
	const budget = new TextBudget(options.maxChars);
	const notes: string[] = [];
	let previous: Block | undefined;
	for (const block of blocks) {
		const together = previous?.kind === "list" && block.kind === "list";
		if (previous && !together && !budget.add("")) break;
		if (!budget.add(block.text)) break;
		previous = block;
	}
	if (!budget.truncated) {
		const comments = readComments(zip, context);
		if (comments.length) {
			budget.add("");
			budget.add("## Comments");
			for (const line of comments) if (!budget.add(line)) break;
		}
	}
	if (context.changes.deleted || context.changes.inserted)
		notes.push(
			"This document has tracked changes: deleted text is left out and inserted text is shown as if accepted.",
		);
	if (budget.truncated)
		notes.push(
			`The output was cut at ${count(options.maxChars)} characters; ask for a larger maxChars to read more.`,
		);
	return { text: budget.text, truncated: budget.truncated, notes };
}
