import { inflateSync } from "node:zlib";

/** The most a stream may expand to. */
export const MAX_DECODED = 64 * 1024 * 1024;

/** One entry of a stream's /Filter list with its /DecodeParms numbers. */
export type FilterSpec = { name: string; parms: Record<string, number> };

const FULL_NAMES: Record<string, string> = {
	AHx: "ASCIIHexDecode",
	A85: "ASCII85Decode",
	LZW: "LZWDecode",
	Fl: "FlateDecode",
	RL: "RunLengthDecode",
	CCF: "CCITTFaxDecode",
	DCT: "DCTDecode",
};

/** The canonical name of a filter (abbreviations expanded). */
export const filterName = (name: string): string => FULL_NAMES[name] ?? name;

/* ---------- ASCIIHexDecode ---------- */

export function asciiHexDecode(data: Buffer): Buffer {
	const text = data.toString("latin1");
	const end = text.indexOf(">");
	const digits = (end < 0 ? text : text.slice(0, end)).replace(
		/[^0-9a-fA-F]/g,
		"",
	);
	return Buffer.from(digits.length % 2 ? `${digits}0` : digits, "hex");
}

/* ---------- ASCII85Decode ---------- */

export function ascii85Decode(data: Buffer): Buffer {
	let text = data.toString("latin1");
	const start = text.indexOf("<~");
	if (start >= 0 && start < 8) text = text.slice(start + 2);
	const end = text.indexOf("~>");
	if (end >= 0) text = text.slice(0, end);
	const out: number[] = [];
	const group: number[] = [];
	const flush = (size: number) => {
		let value = 0;
		for (let index = 0; index < 5; index++)
			value = value * 85 + (group[index] ?? 84);
		for (let index = 0; index < size - 1; index++)
			out.push((value >>> (24 - 8 * index)) & 0xff);
		group.length = 0;
	};
	for (const char of text) {
		if (char === "z" && group.length === 0) {
			out.push(0, 0, 0, 0);
			continue;
		}
		const code = char.charCodeAt(0);
		if (code < 33 || code > 117) continue; // whitespace and anything stray
		group.push(code - 33);
		if (group.length === 5) flush(5);
		if (out.length > MAX_DECODED) break;
	}
	if (group.length > 1) flush(group.length);
	return Buffer.from(out);
}

/* ---------- LZWDecode ---------- */

/** LZW as PDF uses it: codes of 9 to 12 bits, most significant bit first,
 * 256 clears the table, 257 ends the data. With the default EarlyChange of 1
 * the code length grows one code earlier than a TIFF-style reader expects. */
export function lzwDecode(data: Buffer, earlyChange = 1): Buffer {
	const out: Buffer[] = [];
	let size = 0;
	let table: Buffer[] = [];
	const reset = () => {
		table = [];
		for (let code = 0; code < 256; code++) table.push(Buffer.from([code]));
		table.push(Buffer.alloc(0), Buffer.alloc(0)); // 256 clear, 257 end
	};
	reset();
	let bits = 9;
	let buffer = 0;
	let held = 0;
	let previous: Buffer | undefined;
	for (const byte of data) {
		buffer = ((buffer << 8) | byte) & 0xffffff;
		held += 8;
		while (held >= bits) {
			const code = (buffer >> (held - bits)) & ((1 << bits) - 1);
			held -= bits;
			if (code === 256) {
				reset();
				bits = 9;
				previous = undefined;
				continue;
			}
			if (code === 257) return Buffer.concat(out);
			let entry: Buffer | undefined = table[code];
			if (!entry || (code >= 258 && code >= table.length)) {
				if (!previous || code !== table.length) return Buffer.concat(out);
				// The code being defined right now: previous plus its own first byte.
				entry = Buffer.concat([previous, previous.subarray(0, 1)]);
			}
			out.push(entry);
			size += entry.length;
			if (size > MAX_DECODED) return Buffer.concat(out);
			if (previous && table.length < 4096)
				table.push(Buffer.concat([previous, entry.subarray(0, 1)]));
			previous = entry;
			const next = table.length + earlyChange;
			bits = next >= 2048 ? 12 : next >= 1024 ? 11 : next >= 512 ? 10 : 9;
		}
	}
	return Buffer.concat(out);
}

/* ---------- RunLengthDecode ---------- */

export function runLengthDecode(data: Buffer): Buffer {
	const out: number[] = [];
	for (let at = 0; at < data.length; ) {
		const length = data[at++] as number;
		if (length === 128) break;
		if (length < 128) {
			for (let index = 0; index <= length && at < data.length; index++)
				out.push(data[at++] as number);
		} else {
			const byte = data[at++];
			if (byte === undefined) break;
			for (let index = 0; index < 257 - length; index++) out.push(byte);
		}
		if (out.length > MAX_DECODED) break;
	}
	return Buffer.from(out);
}

/* ---------- FlateDecode and predictors ---------- */

export function inflate(data: Buffer): Buffer | undefined {
	try {
		return inflateSync(data, { maxOutputLength: MAX_DECODED });
	} catch {
		try {
			// A stream cut short still yields what was written.
			return inflateSync(data, {
				maxOutputLength: MAX_DECODED,
				finishFlush: 2,
			});
		} catch {
			return undefined;
		}
	}
}

const paeth = (left: number, up: number, upLeft: number): number => {
	const estimate = left + up - upLeft;
	const a = Math.abs(estimate - left);
	const b = Math.abs(estimate - up);
	const c = Math.abs(estimate - upLeft);
	return a <= b && a <= c ? left : b <= c ? up : upLeft;
};

/** Undoes a PNG predictor (10-15) or the TIFF predictor (2). */
export function undoPredictor(
	data: Buffer,
	parms: Record<string, number>,
): Buffer {
	const predictor = parms.Predictor ?? 1;
	if (predictor < 2) return data;
	const colors = parms.Colors ?? 1;
	const bits = parms.BitsPerComponent ?? 8;
	const columns = parms.Columns ?? 1;
	const rowBytes = Math.ceil((colors * bits * columns) / 8);
	const pixel = Math.max(1, Math.ceil((colors * bits) / 8));
	if (rowBytes <= 0 || rowBytes > 1 << 24) return data;
	if (predictor === 2) {
		// TIFF: each sample is stored as the difference from the one before.
		if (bits !== 8) return data;
		const out = Buffer.from(data);
		for (let row = 0; row + rowBytes <= out.length; row += rowBytes)
			for (let at = pixel; at < rowBytes; at++)
				out[row + at] =
					((out[row + at] as number) + (out[row + at - pixel] as number)) &
					0xff;
		return out;
	}
	const rows = Math.floor(data.length / (rowBytes + 1));
	const out = Buffer.alloc(rows * rowBytes);
	for (let row = 0; row < rows; row++) {
		const filter = data[row * (rowBytes + 1)] as number;
		const source = row * (rowBytes + 1) + 1;
		const target = row * rowBytes;
		for (let at = 0; at < rowBytes; at++) {
			const value = data[source + at] as number;
			const left = at >= pixel ? (out[target + at - pixel] as number) : 0;
			const up = row > 0 ? (out[target - rowBytes + at] as number) : 0;
			const upLeft =
				row > 0 && at >= pixel
					? (out[target - rowBytes + at - pixel] as number)
					: 0;
			let decoded = value;
			if (filter === 1) decoded = value + left;
			else if (filter === 2) decoded = value + up;
			else if (filter === 3) decoded = value + ((left + up) >> 1);
			else if (filter === 4) decoded = value + paeth(left, up, upLeft);
			out[target + at] = decoded & 0xff;
		}
	}
	return out;
}

/** Runs a stream's filters in order. Undefined when one cannot be undone here
 * (images: DCT, JPX, CCITT, JBIG2) or the data is broken. */
export function applyFilters(
	data: Buffer,
	filters: FilterSpec[],
): Buffer | undefined {
	let current = data;
	for (const filter of filters) {
		switch (filterName(filter.name)) {
			case "ASCIIHexDecode":
				current = asciiHexDecode(current);
				break;
			case "ASCII85Decode":
				current = ascii85Decode(current);
				break;
			case "LZWDecode":
				current = undoPredictor(
					lzwDecode(current, filter.parms.EarlyChange ?? 1),
					filter.parms,
				);
				break;
			case "RunLengthDecode":
				current = runLengthDecode(current);
				break;
			case "FlateDecode": {
				const inflated = inflate(current);
				if (!inflated) return undefined;
				current = undoPredictor(inflated, filter.parms);
				break;
			}
			case "Crypt":
				break; // handled when the stream is decrypted
			default:
				return undefined;
		}
	}
	return current;
}
