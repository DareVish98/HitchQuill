import { deflateRawSync } from "node:zlib";

export type ZipEntry = { name: string; data: Buffer | string };

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(data: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of data)
		crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

// A fixed timestamp (1 Jan 2020) keeps the output byte-for-byte reproducible.
const DOS_TIME = 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

/**
 * Writes a zip archive (deflate, no zip64) from named entries. Office files are
 * zips whose first entry is [Content_Types].xml, so entries keep their order.
 */
export function writeZip(entries: ZipEntry[]): Buffer {
	const locals: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	const seen = new Set<string>();
	for (const entry of entries) {
		if (seen.has(entry.name))
			throw new Error(`duplicate zip entry ${entry.name}`);
		seen.add(entry.name);
		const name = Buffer.from(entry.name, "utf8");
		const raw = Buffer.isBuffer(entry.data)
			? entry.data
			: Buffer.from(entry.data, "utf8");
		const packed = deflateRawSync(raw, { level: 9 });
		const stored = packed.length >= raw.length;
		const body = stored ? raw : packed;
		const method = stored ? 0 : 8;
		const checksum = crc32(raw);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6); // UTF-8 names
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(DOS_TIME, 10);
		local.writeUInt16LE(DOS_DATE, 12);
		local.writeUInt32LE(checksum, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, body);
		const entryHeader = Buffer.alloc(46);
		entryHeader.writeUInt32LE(0x02014b50, 0);
		entryHeader.writeUInt16LE(20, 4);
		entryHeader.writeUInt16LE(20, 6);
		entryHeader.writeUInt16LE(0x0800, 8);
		entryHeader.writeUInt16LE(method, 10);
		entryHeader.writeUInt16LE(DOS_TIME, 12);
		entryHeader.writeUInt16LE(DOS_DATE, 14);
		entryHeader.writeUInt32LE(checksum, 16);
		entryHeader.writeUInt32LE(body.length, 20);
		entryHeader.writeUInt32LE(raw.length, 24);
		entryHeader.writeUInt16LE(name.length, 28);
		entryHeader.writeUInt32LE(offset, 42);
		central.push(entryHeader, name);
		offset += 30 + name.length + body.length;
	}
	if (entries.length > 0xfffe || offset > 0xfffffff0)
		throw new Error("this document is too large to write");
	const directory = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}
