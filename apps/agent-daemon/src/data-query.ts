import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { parseYamlDocuments, YamlUnsupported } from "./yaml-lite.js";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 40_000;
const MAX_STRING = 500;

export type DataFormat = "json" | "yaml" | "csv";

/** RFC 4180-style delimited text: quoted fields, doubled quotes, newlines in quotes. */
export function parseDelimited(text: string, delimiter: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let quoted = false;
	const source = text.replace(/^﻿/, "");
	for (let i = 0; i < source.length; i++) {
		const c = source[i] ?? "";
		if (quoted) {
			if (c === '"' && source[i + 1] === '"') {
				field += '"';
				i++;
			} else if (c === '"') quoted = false;
			else field += c;
		} else if (c === '"' && field === "") quoted = true;
		else if (c === delimiter) {
			row.push(field);
			field = "";
		} else if (c === "\n" || c === "\r") {
			if (c === "\r" && source[i + 1] === "\n") i++;
			row.push(field);
			field = "";
			if (row.some((value) => value !== "") || row.length > 1) rows.push(row);
			row = [];
		} else field += c;
	}
	if (field !== "" || row.length) {
		row.push(field);
		rows.push(row);
	}
	return rows;
}

function csvRecords(
	text: string,
	delimiter: string,
): Array<Record<string, string>> {
	const [header = [], ...body] = parseDelimited(text, delimiter);
	return body.map((cells) =>
		Object.fromEntries(
			header.map((name, i) => [name || `column${i + 1}`, cells[i] ?? ""]),
		),
	);
}

/** A saved MCP tool result is `{content:[{type:"text",text:"<json>"}]}`; the data
 * the model wants is the JSON inside that text. */
function unwrapToolResult(value: unknown): {
	value: unknown;
	unwrapped: boolean;
} {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return { value, unwrapped: false };
	const record = value as Record<string, unknown>;
	const content = record.content;
	// Besides `content`, a saved result carries only small facts about the call
	// (isError, statusCode, _meta, structuredContent); a payload in some other
	// field means this is not that wrapper.
	const wrapperOnly = Object.entries(record).every(
		([key, inner]) =>
			key === "content" ||
			key === "_meta" ||
			key === "structuredContent" ||
			inner === null ||
			["string", "number", "boolean"].includes(typeof inner),
	);
	if (!Array.isArray(content) || content.length !== 1 || !wrapperOnly)
		return { value, unwrapped: false };
	const text = (content[0] as { type?: unknown; text?: unknown } | undefined)
		?.text;
	if (typeof text !== "string" || !/^\s*[{[]/.test(text))
		return { value, unwrapped: false };
	try {
		return { value: JSON.parse(text), unwrapped: true };
	} catch {
		return { value, unwrapped: false };
	}
}

/** The most values a parsed YAML file may expand to once its aliases are
 * followed. Real files are far below this; an alias bomb is far above it. */
export const MAX_EXPANDED_NODES = 2_000_000;

/** How many values `value` holds with every alias followed, counting a shared
 * object once per use. Each distinct object is measured once (memoised), so
 * this takes time in proportion to the file, not to the expanded tree. Stops
 * counting past the limit. */
export function expandedSize(
	value: unknown,
	memo: Map<object, number> = new Map(),
): number {
	if (value === null || typeof value !== "object") return 1;
	const known = memo.get(value);
	if (known !== undefined) return known;
	// An object that contains itself is counted as just itself on re-entry.
	memo.set(value, 1);
	let total = 1;
	for (const inner of Array.isArray(value) ? value : Object.values(value)) {
		total += expandedSize(inner, memo);
		if (total > MAX_EXPANDED_NODES) {
			total = MAX_EXPANDED_NODES + 1;
			break;
		}
	}
	memo.set(value, total);
	return total;
}

export type ParsedData = {
	data: unknown;
	format: DataFormat;
	notes: string[];
};

export function parseData(
	text: string,
	path: string,
	format: DataFormat | "auto",
): ParsedData {
	const extension = extname(path).toLowerCase();
	const chosen: DataFormat =
		format !== "auto"
			? format
			: [".yml", ".yaml"].includes(extension)
				? "yaml"
				: [".csv", ".tsv"].includes(extension)
					? "csv"
					: "json";
	const notes: string[] = [];
	if (chosen === "csv")
		return {
			data: csvRecords(text, extension === ".tsv" ? "\t" : ","),
			format: chosen,
			notes,
		};
	if (chosen === "yaml") {
		try {
			const documents = parseYamlDocuments(text);
			// Aliases share one object, so a small file can stand for an
			// astronomically large tree (an alias bomb). The tree is only read
			// through, never copied, so judge its size as it would expand.
			if (expandedSize(documents) > MAX_EXPANDED_NODES)
				throw new Error(
					"this YAML uses aliases to repeat data until it would expand to millions of values, so it cannot be queried; read the file with read_file instead",
				);
			if (documents.length > 1)
				notes.push(
					`This file has ${documents.length} YAML documents; they are the items of one list, in order.`,
				);
			return {
				data: documents.length > 1 ? documents : (documents[0] ?? null),
				format: chosen,
				notes,
			};
		} catch (error) {
			if (error instanceof YamlUnsupported)
				throw new Error(
					`this YAML could not be read (${error.message}); read the file with read_file instead`,
				);
			throw error;
		}
	}
	try {
		const parsed = JSON.parse(text);
		const { value, unwrapped } = unwrapToolResult(parsed);
		if (unwrapped)
			notes.push("Read the JSON inside the saved tool result's text.");
		return { data: value, format: chosen, notes };
	} catch (error) {
		// JSON lines: one value per line.
		const lines = text.split(/\r?\n/).filter((line) => line.trim());
		if (lines.length > 1)
			try {
				const values = lines.map((line) => JSON.parse(line));
				notes.push("Read the file as JSON lines (one value per line).");
				return { data: values, format: chosen, notes };
			} catch {
				/* fall through to the error below */
			}
		throw new Error(`could not read this as JSON: ${(error as Error).message}`);
	}
}

type Step =
	| { kind: "key"; key: string }
	| { kind: "index"; index: number }
	| { kind: "all" }
	| { kind: "filter"; key: string; op: string; value: string };

/** Splits `a.b[0].c[?x=1]` into steps. Keys with dots go in `["a.b"]`. */
export function parseQueryPath(path: string): Step[] {
	const steps: Step[] = [];
	let i = 0;
	const text = path
		.trim()
		.replace(/^\$\.?/, "")
		.replace(/^\./, "");
	while (i < text.length) {
		const c = text[i] ?? "";
		if (c === ".") {
			i++;
			continue;
		}
		if (c === "[") {
			const close = findClose(text, i);
			const inner = text.slice(i + 1, close).trim();
			i = close + 1;
			if (inner === "*") steps.push({ kind: "all" });
			else if (/^-?\d+$/.test(inner))
				steps.push({ kind: "index", index: Number(inner) });
			else if (inner.startsWith("?")) {
				const match = /^\?\s*([^!=<>~\s]+)\s*(!=|~=|>=|<=|=|>|<)\s*(.*)$/.exec(
					inner,
				);
				if (!match?.[1] || !match[2])
					throw new Error(`cannot read the filter [${inner}]`);
				steps.push({
					kind: "filter",
					key: match[1],
					op: match[2],
					value: (match[3] ?? "").replace(/^(["'])(.*)\1$/, "$2"),
				});
			} else if (/^(["']).*\1$/.test(inner))
				steps.push({ kind: "key", key: inner.slice(1, -1) });
			else throw new Error(`cannot read [${inner}] in the query`);
			continue;
		}
		let j = i;
		while (j < text.length && text[j] !== "." && text[j] !== "[") j++;
		steps.push({ kind: "key", key: text.slice(i, j) });
		i = j;
	}
	return steps;
}

function findClose(text: string, open: number): number {
	let quote = "";
	for (let i = open + 1; i < text.length; i++) {
		const c = text[i] ?? "";
		if (quote) {
			if (c === quote) quote = "";
		} else if (c === '"' || c === "'") quote = c;
		else if (c === "]") return i;
	}
	throw new Error("a [ in the query is not closed");
}

function compare(actual: unknown, op: string, expected: string): boolean {
	const text = actual === null || actual === undefined ? "" : String(actual);
	switch (op) {
		case "=":
			return text === expected || (expected === "null" && actual == null);
		case "!=":
			return text !== expected;
		case "~=":
			return text.toLowerCase().includes(expected.toLowerCase());
		default: {
			// A missing, null or empty value is not the number 0.
			if (text.trim() === "" || expected.trim() === "") return false;
			const a = Number(text);
			const b = Number(expected);
			if (Number.isNaN(a) || Number.isNaN(b)) return false;
			return op === ">"
				? a > b
				: op === "<"
					? a < b
					: op === ">="
						? a >= b
						: a <= b;
		}
	}
}

/** Follows the steps. A wildcard or filter turns the result into a list. */
export function evaluatePath(data: unknown, steps: Step[]): unknown {
	let current: unknown[] = [data];
	let spread = false;
	for (const step of steps) {
		const next: unknown[] = [];
		for (const value of current) {
			if (step.kind === "key") {
				if (value && typeof value === "object" && !Array.isArray(value)) {
					const found = (value as Record<string, unknown>)[step.key];
					if (found !== undefined) next.push(found);
				} else if (Array.isArray(value)) {
					// A key on a list reads that key from every item.
					for (const item of value)
						if (item && typeof item === "object" && !Array.isArray(item)) {
							const found = (item as Record<string, unknown>)[step.key];
							if (found !== undefined) next.push(found);
						}
					spread = true;
				}
			} else if (step.kind === "index") {
				if (Array.isArray(value)) {
					const item =
						value[step.index < 0 ? value.length + step.index : step.index];
					if (item !== undefined) next.push(item);
				}
			} else if (step.kind === "all") {
				spread = true;
				if (Array.isArray(value)) next.push(...value);
				else if (value && typeof value === "object")
					next.push(...Object.values(value));
			} else if (Array.isArray(value)) {
				spread = true;
				for (const item of value)
					if (
						item &&
						typeof item === "object" &&
						compare(getPath(item, step.key), step.op, step.value)
					)
						next.push(item);
			}
		}
		current = next;
	}
	return spread ? current : current[0];
}

function getPath(value: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((out, key) => {
		if (out && typeof out === "object")
			return (out as Record<string, unknown>)[key];
		return undefined;
	}, value);
}

const FUNCTIONS = new Set([
	"length",
	"keys",
	"first",
	"last",
	"unique",
	"sort",
]);

export function applyFunction(value: unknown, name: string): unknown {
	if (!FUNCTIONS.has(name))
		throw new Error(
			`unknown function "${name}"; use ${[...FUNCTIONS].join(", ")}`,
		);
	switch (name) {
		case "length":
			return Array.isArray(value)
				? value.length
				: typeof value === "string"
					? value.length
					: value && typeof value === "object"
						? Object.keys(value).length
						: 0;
		case "keys":
			return value && typeof value === "object" ? Object.keys(value) : [];
		case "first":
			return Array.isArray(value) ? value[0] : value;
		case "last":
			return Array.isArray(value) ? value.at(-1) : value;
		case "unique":
			return Array.isArray(value)
				? [
						...new Map(
							value.map((item) => [JSON.stringify(item), item]),
						).values(),
					]
				: value;
		default:
			return Array.isArray(value)
				? [...value].sort((a, b) =>
						typeof a === "number" && typeof b === "number"
							? a - b
							: String(JSON.stringify(a)).localeCompare(
									String(JSON.stringify(b)),
								),
					)
				: value;
	}
}

/** `path | function | function`. */
export function runQuery(data: unknown, query: string): unknown {
	const [path = "", ...functions] = query
		.split(/\s\|\s/)
		.map((part) => part.trim());
	let result = path ? evaluatePath(data, parseQueryPath(path)) : data;
	for (const name of functions) result = applyFunction(result, name);
	return result;
}

export function project(value: unknown, fields: string[]): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((item) =>
		item && typeof item === "object"
			? Object.fromEntries(fields.map((field) => [field, getPath(item, field)]))
			: item,
	);
}

/** A readable outline: types, sizes and the keys inside, a few levels deep. */
export function outline(value: unknown, depth = 3): unknown {
	if (value === null) return "null";
	if (Array.isArray(value)) {
		const sample = value.find((item) => item !== null && item !== undefined);
		const kinds = new Set(
			value
				.slice(0, 200)
				.map((item) => (Array.isArray(item) ? "array" : typeof item)),
		);
		if (
			sample &&
			typeof sample === "object" &&
			!Array.isArray(sample) &&
			depth > 0
		) {
			const keyCounts = new Map<string, number>();
			for (const item of value.slice(0, 200))
				if (item && typeof item === "object")
					for (const key of Object.keys(item))
						keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
			return {
				_array: `${value.length} items`,
				item: outline(sample, depth),
				...(keyCounts.size > Object.keys(sample).length
					? {
							otherKeysInSomeItems: [...keyCounts.keys()]
								.filter((key) => !(key in sample))
								.slice(0, 20),
						}
					: {}),
			};
		}
		return `array of ${value.length}${kinds.size ? ` (${[...kinds].join("/")})` : ""}`;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (depth <= 0) return `object with ${entries.length} keys`;
		const out: Record<string, unknown> = {};
		for (const [key, inner] of entries.slice(0, 60))
			out[key] = outline(inner, depth - 1);
		if (entries.length > 60) out._more = `${entries.length - 60} more keys`;
		return out;
	}
	if (typeof value === "string")
		return value.length > 60
			? `string (${value.length} chars): ${value.slice(0, 40)}…`
			: `"${value}"`;
	return String(value);
}

/** The most values boundForDisplay visits for one result. */
const DISPLAY_NODE_BUDGET = 50_000;

/** Shortens long strings and long lists so a result stays readable. The
 * values visited are counted (`budget`): shared (aliased) objects would
 * otherwise be walked once per use, and a deep, wide tree is cut off. */
export function boundForDisplay(
	value: unknown,
	limit: number,
	depth = 0,
	budget: { nodes: number } = { nodes: DISPLAY_NODE_BUDGET },
): unknown {
	if (typeof value === "string")
		return value.length > MAX_STRING
			? `${value.slice(0, MAX_STRING)}… (${value.length} chars)`
			: value;
	if (value === null || typeof value !== "object") return value;
	if (depth > 8) return Array.isArray(value) ? "[…]" : "{…}";
	if (--budget.nodes < 0) return "… (result cut off: too large to show)";
	if (Array.isArray(value)) {
		const items = value
			.slice(0, limit)
			.map((item) => boundForDisplay(item, limit, depth + 1, budget));
		return value.length > limit
			? [...items, `… ${value.length - limit} more`]
			: items;
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, inner]) => [
			key,
			boundForDisplay(inner, limit, depth + 1, budget),
		]),
	);
}

export type DataQueryResult = {
	format: DataFormat;
	notes: string[];
	/** The answer, or the file's outline when no query was given. */
	result: unknown;
	outline?: boolean;
	truncated: boolean;
};

export async function queryDataFile(
	path: string,
	options: {
		query?: string;
		fields?: string[];
		format: DataFormat | "auto";
		limit: number;
	},
): Promise<DataQueryResult> {
	const info = await stat(path);
	if (!info.isFile()) throw new Error("that path is not a file");
	if (info.size > MAX_FILE_BYTES)
		throw new Error(
			`the file is ${Math.round(info.size / 1048576)} MB, over the 50 MB limit`,
		);
	const { data, format, notes } = parseData(
		await readFile(path, "utf8"),
		path,
		options.format,
	);
	if (!options.query?.trim()) {
		return {
			format,
			notes,
			result: outline(data),
			outline: true,
			truncated: false,
		};
	}
	let result = runQuery(data, options.query);
	if (result === undefined || (Array.isArray(result) && result.length === 0)) {
		notes.push(
			"The query matched nothing. Run it without a query to see the structure.",
		);
		if (result === undefined) result = null;
	}
	if (options.fields?.length) result = project(result, options.fields);
	const bounded = boundForDisplay(result, options.limit);
	const text = JSON.stringify(bounded);
	return {
		format,
		notes,
		result: bounded,
		truncated:
			(Array.isArray(result) && result.length > options.limit) ||
			text.length > MAX_OUTPUT_CHARS,
	};
}
