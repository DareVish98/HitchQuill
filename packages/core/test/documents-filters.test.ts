import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
	applyFilters,
	ascii85Decode,
	asciiHexDecode,
	lzwDecode,
	runLengthDecode,
	undoPredictor,
} from "../src/documents/pdf-filters.js";

/* ---------- encoders, so the decoders are tested on real round trips ---------- */

function ascii85Encode(data: Buffer): string {
	let out = "";
	for (let at = 0; at < data.length; at += 4) {
		const chunk = data.subarray(at, at + 4);
		let value = 0;
		for (let index = 0; index < 4; index++)
			value = value * 256 + (chunk[index] ?? 0);
		if (chunk.length === 4 && value === 0) {
			out += "z";
			continue;
		}
		const digits: string[] = [];
		for (let index = 0; index < 5; index++) {
			digits.unshift(String.fromCharCode((value % 85) + 33));
			value = Math.floor(value / 85);
		}
		out += digits.slice(0, chunk.length + 1).join("");
	}
	return `${out}~>`;
}

/** LZW as PDF writes it, honouring EarlyChange. */
function lzwEncode(data: Buffer, earlyChange = 1): Buffer {
	const out: number[] = [];
	let buffer = 0;
	let held = 0;
	let bits = 9;
	const emit = (code: number) => {
		buffer = (buffer << bits) | code;
		held += bits;
		while (held >= 8) {
			out.push((buffer >> (held - 8)) & 0xff);
			held -= 8;
		}
		buffer &= (1 << held) - 1;
	};
	let table = new Map<string, number>();
	let next = 258;
	const reset = () => {
		table = new Map();
		next = 258;
		bits = 9;
	};
	emit(256);
	let current = "";
	for (const byte of data) {
		const candidate = current + String.fromCharCode(byte);
		if (candidate.length === 1 || table.has(candidate)) {
			current = candidate;
			continue;
		}
		emit(
			current.length === 1
				? current.charCodeAt(0)
				: (table.get(current) as number),
		);
		table.set(candidate, next++);
		const wanted = next + earlyChange;
		bits = wanted > 2048 ? 12 : wanted > 1024 ? 11 : wanted > 512 ? 10 : 9;
		if (next >= 4094) {
			emit(256);
			reset();
		}
		current = String.fromCharCode(byte);
	}
	if (current)
		emit(
			current.length === 1
				? current.charCodeAt(0)
				: (table.get(current) as number),
		);
	emit(257);
	if (held > 0) out.push((buffer << (8 - held)) & 0xff);
	return Buffer.from(out);
}

/** Rows filtered with one PNG filter type (0-4), each prefixed by its type. */
function pngEncode(rows: Buffer[], filter: number, pixel = 1): Buffer {
	const out: number[] = [];
	rows.forEach((row, index) => {
		out.push(filter);
		const above =
			index > 0 ? (rows[index - 1] as Buffer) : Buffer.alloc(row.length);
		for (let at = 0; at < row.length; at++) {
			const left = at >= pixel ? (row[at - pixel] as number) : 0;
			const up = above[at] as number;
			const upLeft = at >= pixel ? (above[at - pixel] as number) : 0;
			const raw = row[at] as number;
			let predicted = 0;
			if (filter === 1) predicted = left;
			else if (filter === 2) predicted = up;
			else if (filter === 3) predicted = (left + up) >> 1;
			else if (filter === 4) {
				const estimate = left + up - upLeft;
				const a = Math.abs(estimate - left);
				const b = Math.abs(estimate - up);
				const c = Math.abs(estimate - upLeft);
				predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
			}
			out.push((raw - predicted) & 0xff);
		}
	});
	return Buffer.from(out);
}

const sample = (length: number) => {
	const bytes = Buffer.alloc(length);
	let seed = 12345;
	for (let index = 0; index < length; index++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		// Repetitive enough for a dictionary coder to grow its table.
		bytes[index] =
			index % 7 === 0
				? seed & 0xff
				: ("text and more text "[index % 19]?.charCodeAt(0) ?? 0);
	}
	return bytes;
};

describe("ASCIIHexDecode", () => {
	it("reads hex digits, ignoring spaces, stopping at >, padding an odd digit", () => {
		expect(
			asciiHexDecode(Buffer.from("48 65 6C\n6C6F>ignored")).toString(),
		).toBe("Hello");
		expect(asciiHexDecode(Buffer.from("414>")).toString("hex")).toBe("4140");
		expect(asciiHexDecode(Buffer.from("")).length).toBe(0);
	});
});

describe("ASCII85Decode", () => {
	it("round-trips data of every length, with the optional <~ marker", () => {
		for (let length = 0; length <= 23; length++) {
			const data = Buffer.from(
				Array.from({ length }, (_, i) => (i * 37 + 5) & 0xff),
			);
			expect(ascii85Decode(Buffer.from(ascii85Encode(data))).equals(data)).toBe(
				true,
			);
			expect(
				ascii85Decode(Buffer.from(`<~${ascii85Encode(data)}`)).equals(data),
			).toBe(true);
		}
	});

	it("reads z as four zero bytes and skips whitespace", () => {
		expect(ascii85Decode(Buffer.from("z~>")).equals(Buffer.alloc(4))).toBe(
			true,
		);
		expect(ascii85Decode(Buffer.from('87cUR\nD]i,\t"Ebo80~>')).toString()).toBe(
			"Hello World!",
		);
	});
});

describe("LZWDecode", () => {
	it("decodes the example in the PDF specification", () => {
		const encoded = Buffer.from([
			0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01,
		]);
		expect(lzwDecode(encoded).toString()).toBe("-----A---B");
	});

	it("round-trips large data, through every code length, with EarlyChange 1 and 0", () => {
		const data = sample(40_000);
		for (const early of [1, 0]) {
			const decoded = lzwDecode(lzwEncode(data, early), early);
			expect(decoded.length).toBe(data.length);
			expect(decoded.equals(data)).toBe(true);
		}
	});

	it("stops at a damaged code instead of looping", () => {
		const out = lzwDecode(Buffer.from([0xff, 0xff, 0xff, 0xff]));
		expect(out.length).toBeLessThan(10);
	});
});

describe("RunLengthDecode", () => {
	it("copies literal runs, repeats a byte, and stops at 128", () => {
		const encoded = Buffer.from([2, 97, 98, 99, 254, 120, 128, 1, 2, 3]);
		expect(runLengthDecode(encoded).toString()).toBe("abcxxx");
	});
});

describe("predictors", () => {
	const rows = [
		Buffer.from([10, 20, 30, 40, 50, 60]),
		Buffer.from([12, 22, 33, 44, 55, 66]),
		Buffer.from([1, 255, 128, 0, 77, 99]),
	];
	const flat = Buffer.concat(rows);

	it("undoes each PNG filter type", () => {
		for (const filter of [0, 1, 2, 3, 4]) {
			const encoded = pngEncode(rows, filter);
			const decoded = undoPredictor(encoded, { Predictor: 15, Columns: 6 });
			expect(decoded.equals(flat), `filter ${filter}`).toBe(true);
		}
	});

	it("undoes PNG filters over multi-byte pixels", () => {
		const encoded = pngEncode(rows, 4, 3);
		expect(
			undoPredictor(encoded, { Predictor: 12, Columns: 2, Colors: 3 }).equals(
				flat,
			),
		).toBe(true);
	});

	it("undoes the TIFF predictor", () => {
		const encoded = Buffer.concat(
			rows.map((row) =>
				Buffer.from(
					row.map((value, at) =>
						at === 0 ? value : (value - (row[at - 1] as number)) & 0xff,
					),
				),
			),
		);
		expect(
			undoPredictor(encoded, { Predictor: 2, Columns: 6 }).equals(flat),
		).toBe(true);
	});

	it("leaves data alone when there is no predictor", () => {
		expect(undoPredictor(flat, {}).equals(flat)).toBe(true);
		expect(undoPredictor(flat, { Predictor: 1 }).equals(flat)).toBe(true);
	});
});

describe("filter chains", () => {
	it("applies filters in order, with parameters for each", () => {
		const text = Buffer.from("BT /F1 12 Tf (chained) Tj ET".repeat(20));
		const flated = deflateSync(text);
		const ascii = Buffer.from(ascii85Encode(flated));
		expect(
			applyFilters(ascii, [
				{ name: "ASCII85Decode", parms: {} },
				{ name: "FlateDecode", parms: {} },
			])?.equals(text),
		).toBe(true);
		// Abbreviated names, hex then LZW.
		const hex = Buffer.from(`${lzwEncode(text).toString("hex")}>`);
		expect(
			applyFilters(hex, [
				{ name: "AHx", parms: {} },
				{ name: "LZW", parms: {} },
			])?.equals(text),
		).toBe(true);
	});

	it("runs a Flate predictor after inflating", () => {
		const encoded = deflateSync(
			pngEncode([Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6])], 2),
		);
		const out = applyFilters(encoded, [
			{ name: "FlateDecode", parms: { Predictor: 12, Columns: 3 } },
		]);
		expect([...(out ?? [])]).toEqual([1, 2, 3, 4, 5, 6]);
	});

	it("gives up on an image filter or broken data", () => {
		expect(
			applyFilters(Buffer.from("x"), [{ name: "DCTDecode", parms: {} }]),
		).toBeUndefined();
		expect(
			applyFilters(Buffer.from("not flate"), [
				{ name: "FlateDecode", parms: {} },
			]),
		).toBeUndefined();
	});
});
