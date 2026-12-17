import { count, parsePageList, TextBudget } from "./render.js";
import { maxOf, pushAll } from "./util.js";
import { readRelationships, resolvePart } from "./xlsx.js";
import {
	child,
	elements,
	find,
	path,
	sideTree,
	textOf,
	tokenize,
	type XmlNode,
} from "./xml.js";
import type { ZipArchive } from "./zip.js";

export type PptxOptions = { pages?: string; maxChars: number };

export type PptxResult = {
	text: string;
	truncated: boolean;
	notes: string[];
	pageCount: number;
};

/** The slide part paths, in presentation order. */
function slidePaths(zip: ZipArchive): string[] {
	const xml = zip.text("ppt/presentation.xml");
	const ordered: string[] = [];
	if (xml) {
		const relationships = readRelationships(
			zip,
			"ppt/_rels/presentation.xml.rels",
		);
		tokenize(xml, {
			open(name, attributes) {
				if (name !== "sldId") return;
				// The relationship id is the prefixed `r:id`; plain `id` is the slide's
				// own number, and either can come first.
				const target = relationships.get(
					attributes["r:id"] ?? attributes.id ?? "",
				)?.target;
				if (target) ordered.push(resolvePart("ppt/presentation.xml", target));
			},
		});
	}
	const found = ordered.filter((path) => zip.has(path));
	if (found.length) return found;
	// No usable slide list: fall back to the numbered files.
	return zip
		.names()
		.filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
		.sort(
			(a, b) =>
				Number(/\d+/.exec(a.split("/").at(-1) ?? "")?.[0]) -
				Number(/\d+/.exec(b.split("/").at(-1) ?? "")?.[0]),
		);
}

const placeholderType = (shape: XmlNode): string | undefined =>
	path(shape, "nvSpPr", "nvPr", "ph")?.attributes.type;

/** The paragraphs of a text body: runs, fields and line breaks. */
function paragraphs(body: XmlNode): Array<{ text: string; level: number }> {
	const out: Array<{ text: string; level: number }> = [];
	for (const paragraph of elements(body, "p")) {
		let text = "";
		for (const item of elements(paragraph)) {
			if (item.name === "r" || item.name === "fld") {
				const run = child(item, "t");
				if (run) text += textOf(run);
			} else if (item.name === "br") text += "\n";
		}
		const level = Number(path(paragraph, "pPr")?.attributes.lvl ?? 0) || 0;
		if (text.trim()) out.push({ text: text.trim(), level });
	}
	return out;
}

function tableLines(table: XmlNode): string[] {
	const rows = elements(table, "tr").map((row) =>
		elements(row, "tc").map((cell) =>
			elements(child(cell, "txBody") ?? cell, "p")
				.map((p) => textOf(p).trim())
				.filter(Boolean)
				.join(" ⏎ ")
				.replace(/\|/g, "\\|"),
		),
	);
	if (!rows.length) return [];
	const width = maxOf(rows.map((row) => row.length));
	const line = (cells: string[]) =>
		`| ${[...cells, ...Array(width - cells.length).fill("")].join(" | ")} |`;
	const [head = [], ...rest] = rows;
	return [line(head), line(Array(width).fill("---")), ...rest.map(line)];
}

type Slide = { title?: string; lines: string[] };

/** A slide's title, body text and tables in reading order. */
function readSlide(tree: XmlNode): Slide {
	const slide: Slide = { lines: [] };
	const visit = (node: XmlNode) => {
		for (const item of elements(node)) {
			if (item.name === "grpSp" || item.name === "spTree") visit(item);
			else if (item.name === "sp") {
				const body = child(item, "txBody");
				if (!body) continue;
				const type = placeholderType(item);
				const items = paragraphs(body);
				if ((type === "title" || type === "ctrTitle") && !slide.title)
					slide.title = items.map((item) => item.text).join(" ");
				else
					for (const item of items) {
						const bullet = !type || type === "body" || type === "obj";
						slide.lines.push(
							`${"  ".repeat(item.level)}${bullet ? "- " : ""}${item.text}`,
						);
					}
			} else if (item.name === "graphicFrame") {
				const table = path(item, "graphic", "graphicData", "tbl");
				if (table) pushAll(slide.lines, tableLines(table));
			}
		}
	};
	visit(find(tree, "spTree") ?? tree);
	return slide;
}

function readNotes(zip: ZipArchive, slidePath: string): string {
	const folder = slidePath.split("/").slice(0, -1).join("/");
	const file = slidePath.split("/").at(-1) ?? "";
	for (const { target, type } of readRelationships(
		zip,
		`${folder}/_rels/${file}.rels`,
	).values()) {
		if (!type.endsWith("/notesSlide")) continue;
		const xml = zip.text(resolvePart(slidePath, target));
		if (!xml) continue;
		const tree = sideTree(xml);
		if (!tree) continue;
		const parts: string[] = [];
		const visit = (node: XmlNode) => {
			for (const item of elements(node)) {
				if (item.name === "grpSp" || item.name === "spTree") visit(item);
				else if (item.name === "sp" && placeholderType(item) === "body") {
					const body = child(item, "txBody");
					if (body)
						pushAll(
							parts,
							paragraphs(body).map((item) => item.text),
						);
				}
			}
		};
		visit(find(tree, "spTree") ?? tree);
		return parts.join(" ");
	}
	return "";
}

export function readPptx(zip: ZipArchive, options: PptxOptions): PptxResult {
	const paths = slidePaths(zip);
	if (!paths.length)
		throw new Error("this does not look like a presentation (no slides found)");
	const notes: string[] = [];
	let wanted = paths.map((_, index) => index + 1);
	if (options.pages) {
		const { pages, outOfRange } = parsePageList(options.pages, paths.length);
		wanted = pages;
		if (outOfRange.length)
			notes.push(
				`The presentation has ${count(paths.length)} slides; there is no slide ${outOfRange.slice(0, 5).join(", ")}.`,
			);
	}
	const budget = new TextBudget(options.maxChars);
	for (const number of wanted) {
		const path = paths[number - 1] as string;
		const xml = zip.text(path);
		if (xml === undefined) continue;
		const slideTree = sideTree(xml);
		if (!slideTree) {
			notes.push(`Slide ${number} is too large to read.`);
			continue;
		}
		const slide = readSlide(slideTree);
		if (budget.lines.length) budget.add("");
		const heading = `## Slide ${number}${slide.title ? `: ${slide.title}` : ""}`;
		if (!budget.add(heading)) break;
		let cut = false;
		for (const line of slide.lines) if (!budget.add(line)) cut = true;
		const spoken = readNotes(zip, path);
		if (spoken && !cut) budget.add(`Notes: ${spoken}`);
		if (budget.truncated) break;
	}
	if (budget.truncated)
		notes.push(
			`The output was cut at ${count(options.maxChars)} characters; ask for specific slides (pages, like 3-5) to read more.`,
		);
	return {
		text: budget.text,
		truncated: budget.truncated,
		notes,
		pageCount: paths.length,
	};
}
