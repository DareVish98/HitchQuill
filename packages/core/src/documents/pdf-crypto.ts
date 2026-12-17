import {
	createCipheriv,
	createDecipheriv,
	createHash,
	timingSafeEqual,
} from "node:crypto";

/**
 * The PDF "Standard" security handler, enough to open files that have no
 * password to open them (the empty user password): RC4 40/128-bit
 * (V1, V2), crypt filters with RC4 or AES-128 (V4) and AES-256 (V5,
 * revisions 5 and 6).
 */

export type EncryptionSettings = {
	/** /V */
	version: number;
	/** /R */
	revision: number;
	/** key length in bytes (V1, V2) */
	keyBytes: number;
	owner: Buffer;
	user: Buffer;
	/** /OE and /UE (V5) */
	ownerKey?: Buffer;
	userKey?: Buffer;
	permissions: number;
	encryptMetadata: boolean;
	/** first element of the trailer /ID */
	id: Buffer;
	/** methods for streams and strings (V4, V5) */
	streams: Method;
	strings: Method;
};

export type Method = "none" | "rc4" | "aes128" | "aes256";

export class PasswordRequired extends Error {
	constructor() {
		super("this file is password protected");
	}
}

export class UnsupportedEncryption extends Error {}

const PADDING = Buffer.from(
	"28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a",
	"hex",
);

const md5 = (...parts: Buffer[]) =>
	createHash("md5").update(Buffer.concat(parts)).digest();

export function rc4(key: Buffer, data: Buffer): Buffer {
	const state = new Uint8Array(256);
	for (let i = 0; i < 256; i++) state[i] = i;
	let j = 0;
	for (let i = 0; i < 256; i++) {
		j = (j + (state[i] as number) + (key[i % key.length] as number)) & 255;
		const swap = state[i] as number;
		state[i] = state[j] as number;
		state[j] = swap;
	}
	const out = Buffer.alloc(data.length);
	let a = 0;
	let b = 0;
	for (let n = 0; n < data.length; n++) {
		a = (a + 1) & 255;
		b = (b + (state[a] as number)) & 255;
		const swap = state[a] as number;
		state[a] = state[b] as number;
		state[b] = swap;
		out[n] =
			(data[n] as number) ^
			(state[((state[a] as number) + (state[b] as number)) & 255] as number);
	}
	return out;
}

function cbc(
	algorithm: "aes-128-cbc" | "aes-256-cbc",
	key: Buffer,
	iv: Buffer,
	data: Buffer,
	padded: boolean,
): Buffer {
	const decipher = createDecipheriv(algorithm, key, iv);
	decipher.setAutoPadding(false);
	const plain = Buffer.concat([decipher.update(data), decipher.final()]);
	if (!padded || plain.length === 0) return plain;
	const pad = plain[plain.length - 1] as number;
	return pad >= 1 && pad <= 16 && pad <= plain.length
		? plain.subarray(0, plain.length - pad)
		: plain;
}

/** AES-CBC data whose first 16 bytes are the IV; PKCS#5 padded. */
function aesStream(
	algorithm: "aes-128-cbc" | "aes-256-cbc",
	key: Buffer,
	data: Buffer,
): Buffer {
	if (data.length < 32) return Buffer.alloc(0);
	const body = data.subarray(16, 16 + Math.floor((data.length - 16) / 16) * 16);
	return cbc(algorithm, key, data.subarray(0, 16), body, true);
}

/* ---------- key derivation ---------- */

function legacyKey(settings: EncryptionSettings, password: Buffer): Buffer {
	const padded = Buffer.concat([password, PADDING]).subarray(0, 32);
	const permissions = Buffer.alloc(4);
	permissions.writeInt32LE(settings.permissions | 0);
	let hash = md5(
		padded,
		settings.owner.subarray(0, 32),
		permissions,
		settings.id,
		settings.revision >= 4 && !settings.encryptMetadata
			? Buffer.from([255, 255, 255, 255])
			: Buffer.alloc(0),
	);
	const length = settings.revision === 2 ? 5 : settings.keyBytes;
	if (settings.revision >= 3)
		for (let i = 0; i < 50; i++) hash = md5(hash.subarray(0, length));
	return hash.subarray(0, length);
}

function legacyUserMatches(settings: EncryptionSettings, key: Buffer): boolean {
	if (settings.revision === 2)
		return rc4(key, PADDING).equals(settings.user.subarray(0, 32));
	let check = rc4(key, md5(PADDING, settings.id));
	for (let i = 1; i <= 19; i++)
		check = rc4(Buffer.from(key.map((byte) => byte ^ i)), check);
	return check.equals(settings.user.subarray(0, 16));
}

/** Algorithm 2.B of ISO 32000-2 (revision 6). */
function hash2B(password: Buffer, salt: Buffer, udata: Buffer): Buffer {
	let k: Buffer = createHash("sha256")
		.update(Buffer.concat([password, salt, udata]))
		.digest();
	let last = 0;
	for (let round = 0; round < 64 || last > round - 32; round++) {
		const unit = Buffer.concat([password, k, udata]);
		const repeated = Buffer.concat(Array.from({ length: 64 }, () => unit));
		const cipher = createCipheriv(
			"aes-128-cbc",
			k.subarray(0, 16),
			k.subarray(16, 32),
		);
		cipher.setAutoPadding(false);
		const e = Buffer.concat([cipher.update(repeated), cipher.final()]);
		let sum = 0;
		for (let i = 0; i < 16; i++) sum += e[i] as number;
		const algorithm = ["sha256", "sha384", "sha512"][sum % 3] as string;
		k = createHash(algorithm).update(e).digest();
		last = e[e.length - 1] as number;
	}
	return k.subarray(0, 32);
}

function aes256Key(settings: EncryptionSettings, password: Buffer): Buffer {
	const hash = (salt: Buffer) =>
		settings.revision >= 6
			? hash2B(password, salt, Buffer.alloc(0))
			: createHash("sha256")
					.update(Buffer.concat([password, salt]))
					.digest();
	const user = settings.user;
	if (user.length < 48 || !settings.userKey || settings.userKey.length < 32)
		throw new UnsupportedEncryption("the encryption entries are malformed");
	const valid = hash(user.subarray(32, 40));
	if (!timingSafeEqual(valid, user.subarray(0, 32)))
		throw new PasswordRequired();
	const intermediate = hash(user.subarray(40, 48));
	return cbc(
		"aes-256-cbc",
		intermediate,
		Buffer.alloc(16),
		settings.userKey.subarray(0, 32),
		false,
	);
}

/** The file key for the empty user password; throws PasswordRequired. */
export function fileKey(settings: EncryptionSettings): Buffer {
	const empty = Buffer.alloc(0);
	if (settings.version === 5) return aes256Key(settings, empty);
	const key = legacyKey(settings, empty);
	if (!legacyUserMatches(settings, key)) throw new PasswordRequired();
	return key;
}

/* ---------- decrypting ---------- */

export type Decryptor = {
	stream(id: number, generation: number, data: Buffer): Buffer;
	/** the method used for streams, so a caller can tell if there is one */
	method: Method;
};

function objectKey(
	key: Buffer,
	id: number,
	generation: number,
	aes: boolean,
): Buffer {
	const extra = Buffer.from([
		id & 255,
		(id >> 8) & 255,
		(id >> 16) & 255,
		generation & 255,
		(generation >> 8) & 255,
	]);
	const hash = md5(key, extra, aes ? Buffer.from("sAlT") : Buffer.alloc(0));
	return hash.subarray(0, Math.min(key.length + 5, 16));
}

export function makeDecryptor(settings: EncryptionSettings): Decryptor {
	const key = fileKey(settings);
	const method = settings.streams;
	return {
		method,
		stream(id, generation, data) {
			switch (method) {
				case "none":
					return data;
				case "rc4":
					return rc4(objectKey(key, id, generation, false), data);
				case "aes128":
					return aesStream(
						"aes-128-cbc",
						objectKey(key, id, generation, true),
						data,
					);
				case "aes256":
					return aesStream("aes-256-cbc", key, data);
			}
		},
	};
}
