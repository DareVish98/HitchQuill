import { inflateRawSync } from "node:zlib";

/** What a zip may hold before it is refused (zip bombs, runaway files). */
export type ZipLimits = {
	maxEntries: number;
	maxTotalBytes: number;
	maxEntryBytes: number;
};

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
	maxEntries: 2000,
	maxTotalBytes: 300 * 1024 * 1024,
	maxEntryBytes: 100 * 1024 * 1024,
};

const END_OF_DIRECTORY = 0x06054b50;
const CENTRAL_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
/** The end-of-directory record is at most 22 bytes plus a 64 KB comment. */
const END_SEARCH = 22 + 0xffff;

type Entry = {
	name: string;
	method: number;
	compressedSize: number;
	size: number;
	offset: number;
};

/** The first bytes of an old-style Office file, which is how an encrypted
 * .xlsx/.docx/.pptx is stored (not as a zip). */
const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export function looksEncryptedOffice(bytes: Buffer): boolean {
	return bytes.length >= 8 && bytes.subarray(0, 8).equals(OLE_MAGIC);
}

export class ZipArchive {
	private readonly entries = new Map<string, Entry>();
	/** Bytes actually inflated so far, across every read. */
	private inflated = 0;
	private readonly counted = new Set<string>();
	/** Per local-header offset, the next offset (or the directory) that bounds it. */
	private readonly limitOf = new Map<number, number>();

	constructor(
		private readonly bytes: Buffer,
		private readonly limits: ZipLimits = DEFAULT_ZIP_LIMITS,
	) {
		this.index();
	}

	/** Reads the central directory, refusing anything over the limits. */
	private index(): void {
		const { bytes } = this;
		let end = -1;
		const stop = Math.max(0, bytes.length - END_SEARCH);
		for (let at = bytes.length - 22; at >= stop; at--) {
			if (bytes.readUInt32LE(at) === END_OF_DIRECTORY) {
				end = at;
				break;
			}
		}
		if (end < 0) throw new Error("not a zip file");
		const count = bytes.readUInt16LE(end + 10);
		const directorySize = bytes.readUInt32LE(end + 12);
		let at = bytes.readUInt32LE(end + 16);
		if (count === 0xffff || directorySize === 0xffffffff || at === 0xffffffff)
			throw new Error("zip64 files are not supported");
		if (count > this.limits.maxEntries)
			throw new Error(`the file holds too many parts (${count})`);
		let total = 0;
		const directoryStart = at;
		const offsets = new Set<number>();
		for (let index = 0; index < count; index++) {
			if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== CENTRAL_ENTRY)
				throw new Error("the zip directory is damaged");
			const flags = bytes.readUInt16LE(at + 8);
			const method = bytes.readUInt16LE(at + 10);
			const compressedSize = bytes.readUInt32LE(at + 20);
			const size = bytes.readUInt32LE(at + 24);
			const nameLength = bytes.readUInt16LE(at + 28);
			const extraLength = bytes.readUInt16LE(at + 30);
			const commentLength = bytes.readUInt16LE(at + 32);
			const offset = bytes.readUInt32LE(at + 42);
			const name = bytes.toString("utf8", at + 46, at + 46 + nameLength);
			if (flags & 1) throw new Error("this file is password protected");
			if (size > this.limits.maxEntryBytes)
				throw new Error(`"${name}" is too large to read (${size} bytes)`);
			total += size;
			if (total > this.limits.maxTotalBytes)
				throw new Error("the file expands to too much data to read safely");
			// Parts that start at the same place share their bytes: a way to make
			// a small file claim many large parts.
			if (offsets.has(offset))
				throw new Error("the zip holds overlapping parts");
			offsets.add(offset);
			this.entries.set(name, { name, method, compressedSize, size, offset });
			at += 46 + nameLength + extraLength + commentLength;
		}
		const sorted = [...offsets].sort((a, b) => a - b);
		sorted.forEach((offset, position) => {
			this.limitOf.set(offset, sorted[position + 1] ?? directoryStart);
		});
	}

	names(): string[] {
		return [...this.entries.keys()];
	}

	has(name: string): boolean {
		return this.entries.has(name);
	}

	/** The (decompressed) bytes of a part, or undefined when it is absent. */
	read(name: string): Buffer | undefined {
		const entry = this.entries.get(name);
		if (!entry) return undefined;
		const { bytes } = this;
		if (
			entry.offset + 30 > bytes.length ||
			bytes.readUInt32LE(entry.offset) !== LOCAL_HEADER
		)
			throw new Error(`"${name}" is damaged`);
		const start =
			entry.offset +
			30 +
			bytes.readUInt16LE(entry.offset + 26) +
			bytes.readUInt16LE(entry.offset + 28);
		const data = bytes.subarray(start, start + entry.compressedSize);
		if (data.length !== entry.compressedSize)
			throw new Error(`"${name}" is cut short`);
		// A part's bytes end where the next part (or the directory) begins.
		const limit = this.limitOf.get(entry.offset);
		if (limit !== undefined && start + entry.compressedSize > limit)
			throw new Error(`"${name}" overlaps another part of the file`);
		if (entry.method === 0) return this.account(name, Buffer.from(data), entry);
		if (entry.method !== 8)
			throw new Error(`"${name}" uses an unsupported compression method`);
		let out: Buffer;
		try {
			// Never more than the part says it holds.
			out = inflateRawSync(data, {
				maxOutputLength: Math.max(
					1,
					Math.min(entry.size, this.limits.maxEntryBytes),
				),
			});
		} catch {
			throw new Error(`"${name}" is damaged or too large`);
		}
		return this.account(name, out, entry);
	}

	/** Counts what was really produced against the limits (the sizes a file
	 * declares can be wrong). */
	private account(name: string, out: Buffer, entry: Entry): Buffer {
		if (out.length > entry.size)
			throw new Error(`"${name}" holds more data than it says`);
		// Each part counts once, however often it is read.
		if (!this.counted.has(name)) {
			this.counted.add(name);
			this.inflated += out.length;
		}
		if (this.inflated > this.limits.maxTotalBytes)
			throw new Error("the file expands to too much data to read safely");
		return out;
	}

	text(name: string): string | undefined {
		return this.read(name)?.toString("utf8").replace(/^﻿/, "");
	}
}
