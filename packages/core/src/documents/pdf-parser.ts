import {
	type EncryptionSettings,
	type Method,
	makeDecryptor,
	PasswordRequired,
	UnsupportedEncryption,
} from "./pdf-crypto.js";
import { applyFilters, type FilterSpec } from "./pdf-filters.js";

export const MAX_PAGES = 20_000;

/* ---------- a small PDF value parser ---------- */

export type PdfName = { name: string };
export type PdfString = { bytes: Buffer };
export type PdfRef = { ref: number };
export type PdfOperator = { op: string };
export type PdfDict = { dict: Record<string, PdfValue> };
export type PdfValue =
	| number
	| boolean
	| null
	| PdfName
	| PdfString
	| PdfRef
	| PdfOperator
	| PdfDict
	| PdfValue[];

export const isName = (value: PdfValue | undefined): value is PdfName =>
	typeof value === "object" && value !== null && "name" in value;
export const isString = (value: PdfValue | undefined): value is PdfString =>
	typeof value === "object" && value !== null && "bytes" in value;
export const isRef = (value: PdfValue | undefined): value is PdfRef =>
	typeof value === "object" && value !== null && "ref" in value;
export const isOperator = (value: PdfValue | undefined): value is PdfOperator =>
	typeof value === "object" && value !== null && "op" in value;
export const isDict = (value: PdfValue | undefined): value is PdfDict =>
	typeof value === "object" && value !== null && "dict" in value;

export const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
export const DELIMITERS = new Set(
	"()<>[]{}/%".split("").map((c) => c.charCodeAt(0)),
);

export const isSpace = (code: number) => WHITESPACE.has(code);
export const isRegular = (code: number) =>
	!isSpace(code) && !DELIMITERS.has(code);

export class Parser {
	/** Characters scanned so far, across every call (failed ones included). */
	work = 0;
	/** Set once the scan budget is spent: nothing more is parsed. */
	exhausted = false;
	private readonly workLimit: number;

	constructor(readonly text: string) {
		// Reading a well-formed file scans each character a handful of times at
		// most. A crafted one (thousands of unterminated strings or arrays) would
		// rescan to the end of the text from every start, which is quadratic.
		this.workLimit = text.length * 12 + 1_000_000;
	}

	private spend(chars: number): boolean {
		this.work += chars;
		if (this.work > this.workLimit) this.exhausted = true;
		return !this.exhausted;
	}

	skip(position: number): number {
		let at = position;
		while (at < this.text.length) {
			const code = this.text.charCodeAt(at);
			if (isSpace(code)) at++;
			else if (code === 0x25) {
				while (at < this.text.length && !"\r\n".includes(this.text[at] ?? ""))
					at++;
			} else break;
		}
		this.work += at - position;
		return at;
	}

	/** Reads one value (or operator) at `position`. */
	value(
		position: number,
		depth = 0,
	): { value: PdfValue; end: number } | undefined {
		if (depth > 40 || this.exhausted) return undefined;
		const at = this.skip(position);
		if (at >= this.text.length) return undefined;
		const char = this.text[at] as string;
		if (char === "<" && this.text[at + 1] === "<")
			return this.dictionary(at + 2, depth);
		if (char === "[") return this.array(at + 1, depth);
		if (char === "(") return this.literal(at + 1);
		if (char === "<") return this.hex(at + 1);
		if (char === "/") return this.nameAt(at + 1);
		if (char === ">" || char === "]") return undefined;
		return this.word(at);
	}

	private dictionary(start: number, depth: number) {
		const dict: Record<string, PdfValue> = {};
		let at = start;
		for (let guard = 0; guard < 100_000; guard++) {
			at = this.skip(at);
			if (this.text.startsWith(">>", at))
				return { value: { dict }, end: at + 2 };
			if (this.text[at] !== "/") return undefined;
			const key = this.nameAt(at + 1);
			if (!key) return undefined;
			const read = this.value(key.end, depth + 1);
			if (!read) return undefined;
			dict[(key.value as PdfName).name] = read.value;
			at = read.end;
		}
		return undefined;
	}

	private array(start: number, depth: number) {
		const items: PdfValue[] = [];
		let at = start;
		for (let guard = 0; guard < 1_000_000; guard++) {
			at = this.skip(at);
			if (this.text[at] === "]") return { value: items, end: at + 1 };
			const read = this.value(at, depth + 1);
			if (!read) return undefined;
			items.push(read.value);
			at = read.end;
		}
		return undefined;
	}

	private literal(start: number) {
		const result = this.literalAt(start);
		const scanned = result ? result.end - start : this.text.length - start;
		return this.spend(scanned) ? result : undefined;
	}

	private literalAt(start: number) {
		const bytes: number[] = [];
		let depth = 1;
		let at = start;
		while (at < this.text.length) {
			const code = this.text.charCodeAt(at++);
			if (code === 0x5c) {
				const next = this.text[at++] ?? "";
				const simple: Record<string, number> = {
					n: 10,
					r: 13,
					t: 9,
					b: 8,
					f: 12,
				};
				if (next in simple) bytes.push(simple[next] as number);
				else if (next >= "0" && next <= "7") {
					let octal = next;
					while (
						octal.length < 3 &&
						(this.text[at] ?? "") >= "0" &&
						(this.text[at] ?? "") <= "7"
					)
						octal += this.text[at++];
					bytes.push(Number.parseInt(octal, 8) & 0xff);
				} else if (next === "\r") {
					if (this.text[at] === "\n") at++;
				} else if (next !== "\n") bytes.push(next.charCodeAt(0) & 0xff);
			} else if (code === 0x28) {
				depth++;
				bytes.push(code);
			} else if (code === 0x29) {
				if (--depth === 0)
					return { value: { bytes: Buffer.from(bytes) }, end: at };
				bytes.push(code);
			} else bytes.push(code & 0xff);
		}
		return undefined;
	}

	private hex(start: number) {
		const end = this.text.indexOf(">", start);
		if (!this.spend(end < 0 ? this.text.length - start : end - start))
			return undefined;
		if (end < 0) return undefined;
		let digits = this.text.slice(start, end).replace(/[^0-9a-fA-F]/g, "");
		if (digits.length % 2) digits += "0";
		return { value: { bytes: Buffer.from(digits, "hex") }, end: end + 1 };
	}

	private nameAt(start: number) {
		let at = start;
		while (at < this.text.length && isRegular(this.text.charCodeAt(at))) at++;
		const raw = this.text.slice(start, at);
		const name = raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
		return { value: { name } as PdfValue, end: at };
	}

	/** A number (or reference "12 0 R"), keyword, or operator. */
	private word(start: number) {
		let at = start;
		while (at < this.text.length && isRegular(this.text.charCodeAt(at))) at++;
		if (at === start)
			return {
				value: { op: this.text[start] ?? "" } as PdfValue,
				end: start + 1,
			};
		const token = this.text.slice(start, at);
		this.work += token.length;
		// A number is short. The length check keeps a huge run of digits away
		// from the pattern, which is also written without backtracking.
		if (token.length <= 40 && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)) {
			const number = Number(token);
			if (/^\d+$/.test(token)) {
				const reference = this.reference(at);
				if (reference)
					return { value: { ref: number } as PdfValue, end: reference };
			}
			return { value: number, end: at };
		}
		if (token === "true") return { value: true, end: at };
		if (token === "false") return { value: false, end: at };
		if (token === "null") return { value: null, end: at };
		return { value: { op: token } as PdfValue, end: at };
	}

	/** If " <generation> R" follows, the position after it. */
	private reference(position: number): number | undefined {
		let at = position;
		let spaces = 0;
		while (isSpace(this.text.charCodeAt(at))) {
			at++;
			spaces++;
		}
		const digits = at;
		while (this.text.charCodeAt(at) >= 48 && this.text.charCodeAt(at) <= 57)
			at++;
		if (spaces === 0 || at === digits || at - digits > 5) return undefined;
		let gap = 0;
		while (isSpace(this.text.charCodeAt(at))) {
			at++;
			gap++;
		}
		if (gap === 0 || this.text[at] !== "R") return undefined;
		return isRegular(this.text.charCodeAt(at + 1)) ? undefined : at + 1;
	}
}

/* ---------- objects ---------- */

export type PdfObject = { value: PdfValue; stream?: Buffer };

export type Document = {
	objects: Map<number, PdfObject>;
	/** True when the file was encrypted (and has been decrypted here). */
	encrypted: boolean;
	/** Time and decoded-size limits shared by everything that reads the file. */
	budget?: ReadBudget;
	/** Why only part of the file was read, when a limit was reached. */
	incomplete?: string;
};

/**
 * Limits on one read of a PDF: a wall-clock deadline and a total of decoded
 * bytes. A small crafted file can otherwise ask for hours of work or gigabytes
 * of memory (shared streams, nested forms, page trees that loop).
 */
export class ReadBudget {
	readonly deadline: number;
	decoded = 0;
	stopped: string | undefined;

	constructor(
		readonly maxMs = 20_000,
		readonly maxDecodedBytes = 768 * 1024 * 1024,
		now = Date.now(),
	) {
		this.deadline = now + maxMs;
	}

	/** True once any limit has been reached (and stays true). */
	exceeded(): boolean {
		if (this.stopped) return true;
		if (Date.now() > this.deadline)
			this.stopped = `reading stopped after ${Math.round(this.maxMs / 1000)} seconds`;
		else if (this.decoded > this.maxDecodedBytes)
			this.stopped = "the file expands to more data than can be read here";
		return this.stopped !== undefined;
	}

	charge(bytes: number): void {
		this.decoded += bytes;
	}
}

/** Index of each "N G obj" header, found without a backtracking regex. */
export function objectHeaders(
	text: string,
): Array<{ id: number; generation: number; start: number; body: number }> {
	const headers: Array<{
		id: number;
		generation: number;
		start: number;
		body: number;
	}> = [];
	let at = text.indexOf("obj");
	while (at >= 0) {
		const previous = text.charCodeAt(at - 1);
		const following = text.charCodeAt(at + 3);
		if (
			isSpace(previous) &&
			(isSpace(following) ||
				Number.isNaN(following) ||
				DELIMITERS.has(following))
		) {
			let back = at - 1;
			while (back >= 0 && isSpace(text.charCodeAt(back))) back--;
			const generationEnd = back + 1;
			while (
				back >= 0 &&
				text.charCodeAt(back) >= 48 &&
				text.charCodeAt(back) <= 57
			)
				back--;
			const generationStart = back + 1;
			let id = back;
			while (id >= 0 && isSpace(text.charCodeAt(id))) id--;
			const idEnd = id + 1;
			while (id >= 0 && text.charCodeAt(id) >= 48 && text.charCodeAt(id) <= 57)
				id--;
			const idStart = id + 1;
			if (
				generationEnd > generationStart &&
				idEnd > idStart &&
				generationStart > idEnd &&
				generationEnd - generationStart < 6 &&
				idEnd - idStart < 10
			)
				headers.push({
					id: Number(text.slice(idStart, idEnd)),
					generation: Number(text.slice(generationStart, generationEnd)),
					start: idStart,
					body: at + 3,
				});
		}
		at = text.indexOf("obj", at + 3);
	}
	return headers;
}

/** A stream's filters with their parameters, in the order they were applied. */
function filtersOf(
	dict: Record<string, PdfValue>,
	doc?: Document,
): FilterSpec[] {
	const read = (value: PdfValue | undefined) =>
		doc ? resolve(doc, value) : value;
	const filter = read(dict.Filter);
	const parms = read(dict.DecodeParms ?? dict.DP);
	const names = (
		Array.isArray(filter) ? filter : filter === undefined ? [] : [filter]
	)
		.map(read)
		.filter(isName)
		.map((item) => item.name);
	return names.map((name, index) => {
		const entry = read(
			Array.isArray(parms) ? parms[index] : index === 0 ? parms : undefined,
		);
		const numbers: Record<string, number> = {};
		if (isDict(entry))
			for (const [key, value] of Object.entries(entry.dict)) {
				const number = read(value);
				if (typeof number === "number") numbers[key] = number;
			}
		return { name, parms: numbers };
	});
}

/** A stream's bytes after its filters; undefined when a filter is not supported. */
export function decodeStream(
	object: PdfObject | undefined,
	doc?: Document,
): Buffer | undefined {
	if (!object?.stream) return undefined;
	const budget = doc?.budget;
	if (budget?.exceeded()) return undefined;
	const dict = isDict(object.value) ? object.value.dict : {};
	const decoded = applyFilters(object.stream, filtersOf(dict, doc));
	if (decoded && budget) {
		budget.charge(decoded.length);
		if (budget.exceeded()) return undefined;
	}
	return decoded;
}

export function parseObjects(
	bytes: Buffer,
	budget: ReadBudget = new ReadBudget(),
): Document {
	const text = bytes.toString("latin1");
	const objects = new Map<number, PdfObject>();
	const generations = new Map<number, number>();
	// The next "endstream" at or after a position, remembered: without a cache
	// a file of many streams and no "endstream" rescans to the end every time.
	let endstreamAt = -2;
	const nextEndstream = (from: number): number => {
		if (endstreamAt === -1) return -1;
		if (endstreamAt >= from) return endstreamAt;
		endstreamAt = text.indexOf("endstream", from);
		return endstreamAt;
	};
	let incomplete: string | undefined;
	const headers = objectHeaders(text);
	for (let index = 0; index < headers.length; index++) {
		const { id, generation, body } = headers[index] as (typeof headers)[number];
		if (index % 256 === 0 && budget.exceeded()) {
			incomplete = budget.stopped;
			break;
		}
		// An object's value ends before the next object begins, so parsing it
		// never has to look past that point (an unterminated string or array
		// would otherwise run to the end of the file from every header).
		const regionEnd = headers[index + 1]?.start ?? text.length;
		const region = text.slice(body, regionEnd);
		const parser = new Parser(region);
		const read = parser.value(0);
		if (!read) continue;
		const object: PdfObject = { value: read.value };
		const after = parser.skip(read.end) + body;
		if (isDict(read.value) && text.startsWith("stream", after)) {
			let start = after + 6;
			if (text[start] === "\r" && text[start + 1] === "\n") start += 2;
			else if (text[start] === "\n" || text[start] === "\r") start += 1;
			const declared = read.value.dict.Length;
			let end = typeof declared === "number" ? start + declared : -1;
			if (
				end < start ||
				end > text.length ||
				!/^\s*endstream/.test(text.slice(end, end + 12))
			) {
				end = nextEndstream(start);
				if (end < 0) end = text.length;
				// Drop the line break before "endstream".
				if (text[end - 1] === "\n") end--;
				if (text[end - 1] === "\r") end--;
			}
			object.stream = bytes.subarray(start, end);
		}
		objects.set(id, object);
		generations.set(id, generation);
	}
	const encrypted = decryptObjects(text, objects, generations);
	// Objects packed inside object streams (PDF 1.5 and later).
	for (const object of [...objects.values()]) {
		if (!isDict(object.value) || object.stream === undefined) continue;
		const type = object.value.dict.Type;
		if (!isName(type) || type.name !== "ObjStm") continue;
		if (budget.exceeded()) {
			incomplete = budget.stopped;
			break;
		}
		unpackObjectStream(object, objects, budget);
	}
	return { objects, encrypted, budget, ...(incomplete ? { incomplete } : {}) };
}

export function unpackObjectStream(
	object: PdfObject,
	objects: Map<number, PdfObject>,
	budget?: ReadBudget,
): void {
	const dict = (object.value as PdfDict).dict;
	const data = decodeStream(object, {
		objects,
		encrypted: false,
		...(budget ? { budget } : {}),
	})?.toString("latin1");
	const total = dict.N;
	const first = dict.First;
	if (!data || typeof total !== "number" || typeof first !== "number") return;
	const header = new Parser(data.slice(0, first));
	const entries: Array<{ id: number; offset: number }> = [];
	let at = 0;
	for (let index = 0; index < Math.min(total, 100_000); index++) {
		const id = header.value(at);
		const offset = id ? header.value(id.end) : undefined;
		if (
			!id ||
			!offset ||
			typeof id.value !== "number" ||
			typeof offset.value !== "number"
		)
			break;
		entries.push({ id: id.value, offset: offset.value });
		at = offset.end;
	}
	// Each packed object ends where the next one begins, so none is parsed
	// past that point; entries sharing an offset are parsed once.
	const sorted = [...new Set(entries.map((entry) => entry.offset))].sort(
		(a, b) => a - b,
	);
	const endOf = new Map<number, number>();
	sorted.forEach((offset, index) => {
		endOf.set(offset, sorted[index + 1] ?? data.length - first);
	});
	const parsed = new Map<number, PdfValue | undefined>();
	for (const entry of entries) {
		if (objects.has(entry.id)) continue;
		if (!parsed.has(entry.offset)) {
			const from = first + entry.offset;
			const to = first + (endOf.get(entry.offset) ?? data.length);
			parsed.set(
				entry.offset,
				new Parser(data.slice(from, to)).value(0)?.value,
			);
		}
		const value = parsed.get(entry.offset);
		if (value !== undefined) objects.set(entry.id, { value });
	}
}

/** The trailer (or cross-reference stream) dictionaries, newest first. */
function trailers(
	text: string,
	objects: Map<number, PdfObject>,
): Record<string, PdfValue>[] {
	const found: Record<string, PdfValue>[] = [];
	let at = text.lastIndexOf("trailer");
	while (at >= 0) {
		// A trailer dictionary is small; do not let an unterminated one run on.
		const read = new Parser(text.slice(at + 7, at + 7 + 262_144)).value(0);
		if (read && isDict(read.value)) found.push(read.value.dict);
		if (found.length > 1_000) break;
		at = at > 0 ? text.lastIndexOf("trailer", at - 1) : -1;
	}
	for (const object of objects.values()) {
		if (!isDict(object.value)) continue;
		const type = object.value.dict.Type;
		if (isName(type) && type.name === "XRef") found.push(object.value.dict);
	}
	return found;
}

const methodOf = (name: string, crypt: Record<string, PdfValue>): Method => {
	if (name === "Identity") return "none";
	const filter = crypt[name];
	const method = isDict(filter) ? filter.dict.CFM : undefined;
	if (!isName(method)) return "none";
	if (method.name === "V2") return "rc4";
	if (method.name === "AESV2") return "aes128";
	if (method.name === "AESV3") return "aes256";
	if (method.name === "None") return "none";
	throw new UnsupportedEncryption(
		"this file uses an unknown encryption method",
	);
};

/** Reads the /Encrypt dictionary into settings for pdf-crypto. */
function encryptionSettings(
	doc: Document,
	encrypt: Record<string, PdfValue>,
	id: Buffer,
): EncryptionSettings {
	const read = (key: string) => resolve(doc, encrypt[key]);
	const filter = read("Filter");
	if (isName(filter) && filter.name !== "Standard")
		throw new UnsupportedEncryption(
			`this file uses the ${filter.name} security handler, which cannot be read here`,
		);
	const number = (key: string, fallback: number) => {
		const value = read(key);
		return typeof value === "number" ? value : fallback;
	};
	const bytes = (key: string) => {
		const value = read(key);
		return isString(value) ? value.bytes : undefined;
	};
	const version = number("V", 0);
	const revision = number("R", 2);
	const owner = bytes("O");
	const user = bytes("U");
	if (!owner || !user) throw new PasswordRequired();
	let streams: Method = "rc4";
	let strings: Method = "rc4";
	let keyBytes = Math.min(
		Math.max(Math.floor(number("Length", 40) / 8), 5),
		16,
	);
	if (version === 1) keyBytes = 5;
	else if (version === 4 || version === 5) {
		const cf = dictOf(doc, encrypt.CF) ?? {};
		const name = (key: string) => {
			const value = read(key);
			return isName(value) ? value.name : "Identity";
		};
		streams = methodOf(name("StmF"), cf);
		strings = methodOf(name("StrF"), cf);
		if (version === 4) keyBytes = 16;
	} else if (version !== 2)
		throw new UnsupportedEncryption(
			`this file uses encryption version ${version}, which cannot be read here`,
		);
	if (version === 5 && (revision < 5 || revision > 6))
		throw new UnsupportedEncryption(
			"this file uses an unknown AES-256 revision",
		);
	if (version < 5 && (revision < 2 || revision > 4))
		throw new UnsupportedEncryption(
			`this file uses encryption revision ${revision}, which cannot be read here`,
		);
	const metadata = read("EncryptMetadata");
	const settings: EncryptionSettings = {
		version,
		revision,
		keyBytes,
		owner,
		user,
		permissions: number("P", 0),
		encryptMetadata: metadata !== false,
		id,
		streams,
		strings,
	};
	const ownerKey = bytes("OE");
	const userKey = bytes("UE");
	if (ownerKey) settings.ownerKey = ownerKey;
	if (userKey) settings.userKey = userKey;
	return settings;
}

/**
 * Decrypts every stream in place when the file is encrypted with an empty
 * user password. Throws when a password is needed. Returns whether the file
 * was encrypted.
 */
function decryptObjects(
	text: string,
	objects: Map<number, PdfObject>,
	generations: Map<number, number>,
): boolean {
	const dictionaries = trailers(text, objects);
	const source = dictionaries.find((dict) => dict.Encrypt !== undefined);
	if (!source) return false;
	const doc: Document = { objects, encrypted: true };
	const encrypt = dictOf(doc, source.Encrypt);
	// A damaged encryption dictionary is reported as before: the file is locked.
	if (!encrypt) throw new PasswordRequired();
	const idArray = resolve(doc, dictionaries.find((dict) => dict.ID)?.ID);
	const first = Array.isArray(idArray) ? idArray[0] : undefined;
	const id = isString(first) ? first.bytes : Buffer.alloc(0);
	const settings = encryptionSettings(doc, encrypt, id);
	const decryptor = makeDecryptor(settings);
	const encryptId = isRef(source.Encrypt) ? source.Encrypt.ref : -1;
	if (decryptor.method === "none") return true;
	for (const [objectId, object] of objects) {
		if (object.stream === undefined || objectId === encryptId) continue;
		const dict = isDict(object.value) ? object.value.dict : {};
		const type = dict.Type;
		if (isName(type) && type.name === "XRef") continue;
		if (isName(type) && type.name === "Metadata" && !settings.encryptMetadata)
			continue;
		if (filtersOf(dict).some((spec) => spec.name === "Crypt")) continue;
		object.stream = decryptor.stream(
			objectId,
			generations.get(objectId) ?? 0,
			object.stream,
		);
	}
	return true;
}

/* ---------- pages ---------- */

export type PageInfo = {
	dict: Record<string, PdfValue>;
	resources?: PdfValue;
	/** /Rotate, inherited down the page tree. */
	rotate?: PdfValue;
};

export function resolve(
	doc: Document,
	value: PdfValue | undefined,
): PdfValue | undefined {
	let current = value;
	for (let hop = 0; hop < 8 && isRef(current); hop++)
		current = doc.objects.get(current.ref)?.value;
	return current;
}

export const dictOf = (
	doc: Document,
	value: PdfValue | undefined,
): Record<string, PdfValue> | undefined => {
	const resolved = resolve(doc, value);
	return isDict(resolved) ? resolved.dict : undefined;
};

/** The pages in reading order, via the page tree (or by object number). */
export function listPages(doc: Document): PageInfo[] {
	const typeOf = (dict: Record<string, PdfValue> | undefined) => {
		const type = dict?.Type;
		return isName(type) ? type.name : undefined;
	};
	let root: PdfValue | undefined;
	for (const object of doc.objects.values())
		if (isDict(object.value) && typeOf(object.value.dict) === "Catalog")
			root = object.value.dict.Pages;
	const pages: PageInfo[] = [];
	// A node reached twice (a loop, or a tree that shares its children) is read
	// once, and the walk as a whole is bounded.
	const seen = new Set<number>();
	let visited = 0;
	const visit = (
		node: PdfValue | undefined,
		inherited: { resources?: PdfValue; rotate?: PdfValue },
		depth: number,
	) => {
		if (isRef(node)) {
			if (seen.has(node.ref)) return;
			seen.add(node.ref);
		}
		if (++visited > MAX_PAGES * 4) return;
		const dict = dictOf(doc, node);
		if (!dict || depth > 64 || pages.length >= MAX_PAGES) return;
		const here = {
			resources: dict.Resources ?? inherited.resources,
			rotate: dict.Rotate ?? inherited.rotate,
		};
		const kids = resolve(doc, dict.Kids);
		if (Array.isArray(kids))
			for (const kid of kids) visit(kid, here, depth + 1);
		else if (typeOf(dict) === "Page" || dict.Contents !== undefined)
			pages.push({ dict, ...here });
	};
	if (root) visit(root, {}, 0);
	if (pages.length) return pages;
	// No readable page tree: take every page object in order.
	return [...doc.objects.entries()]
		.filter(
			([, object]) =>
				isDict(object.value) && typeOf(object.value.dict) === "Page",
		)
		.sort((a, b) => a[0] - b[0])
		.map(([, object]) => ({ dict: (object.value as PdfDict).dict }));
}
