import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";

/**
 * Encryption at rest for the few things the control plane holds that are the
 * person's own credentials: the sign-ins that cloud tasks use and the secrets
 * a task is given. AES-256-GCM, envelope style: every value gets its own random
 * data key, and that key is wrapped by a master key kept in configuration, not
 * in the database. Rotating the master key re-wraps the small data keys
 * without touching (or decrypting) the values.
 *
 * Sealed form (one text column):
 *   v1.<key id>.<wrap nonce>.<wrapped data key>.<nonce>.<ciphertext+tag>
 * every part base64url. Both layers bind an `aad` string (what the value is
 * and whose: tenant, owner, row), so a sealed value copied into another row,
 * or another person's, does not open.
 *
 * Keys come from `HITCHQUILL_SECRET_KEYS`: `id:base64key` entries separated by
 * commas, 32 bytes each; the first is used to seal, every one can open.
 * Without a key the features that need one are off. Nothing falls back to
 * storing text in the clear.
 */

const VERSION = "v1";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class SecretBoxError extends Error {}

export type SecretKey = { id: string; key: Buffer };

const b64 = (data: Buffer) => data.toString("base64url");
const unb64 = (text: string) => Buffer.from(text, "base64url");

function seal(key: Buffer, plaintext: Buffer, aad: Buffer) {
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(aad);
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return { nonce, data: Buffer.concat([body, cipher.getAuthTag()]) };
}

function open(key: Buffer, nonce: Buffer, data: Buffer, aad: Buffer): Buffer {
	if (data.length < TAG_BYTES) throw new SecretBoxError("sealed value is cut");
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAAD(aad);
	decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
	try {
		return Buffer.concat([
			decipher.update(data.subarray(0, data.length - TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		// Wrong key, wrong row (aad), or changed bytes: all the same to a caller.
		throw new SecretBoxError("sealed value does not open");
	}
}

export function parseSecretKeys(text: string | undefined): SecretKey[] {
	if (!text?.trim()) return [];
	const keys: SecretKey[] = [];
	for (const entry of text.split(",")) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		const colon = trimmed.indexOf(":");
		const id = colon > 0 ? trimmed.slice(0, colon) : "";
		const raw = colon > 0 ? trimmed.slice(colon + 1) : "";
		if (!/^[A-Za-z0-9_-]{1,32}$/.test(id))
			throw new SecretBoxError(
				"HITCHQUILL_SECRET_KEYS: each key needs an id of letters, digits, - or _ (id:base64key)",
			);
		const key = Buffer.from(raw, "base64");
		if (key.length !== KEY_BYTES)
			throw new SecretBoxError(
				`HITCHQUILL_SECRET_KEYS: key "${id}" must be ${KEY_BYTES} bytes (base64)`,
			);
		if (keys.some((existing) => existing.id === id))
			throw new SecretBoxError(
				`HITCHQUILL_SECRET_KEYS: key id "${id}" is repeated`,
			);
		keys.push({ id, key });
	}
	return keys;
}

export class SecretBox {
	private readonly keys: SecretKey[];

	constructor(keys: SecretKey[]) {
		if (keys.length === 0)
			throw new SecretBoxError("no secret key is configured");
		this.keys = keys;
	}

	/** A box from the environment, or undefined when no key is configured. */
	static fromEnv(env: NodeJS.ProcessEnv = process.env): SecretBox | undefined {
		const keys = parseSecretKeys(env.HITCHQUILL_SECRET_KEYS);
		return keys.length ? new SecretBox(keys) : undefined;
	}

	/** The id of the key new values are sealed with. */
	get activeKeyId(): string {
		return this.keys[0]!.id;
	}

	seal(plaintext: string, aad: string): string {
		const active = this.keys[0]!;
		const aadBytes = Buffer.from(aad, "utf8");
		const dataKey = randomBytes(KEY_BYTES);
		const value = seal(dataKey, Buffer.from(plaintext, "utf8"), aadBytes);
		const wrapped = seal(active.key, dataKey, aadBytes);
		dataKey.fill(0);
		return [
			VERSION,
			active.id,
			b64(wrapped.nonce),
			b64(wrapped.data),
			b64(value.nonce),
			b64(value.data),
		].join(".");
	}

	private parts(sealed: string) {
		const fields = sealed.split(".");
		if (fields.length !== 6 || fields[0] !== VERSION)
			throw new SecretBoxError("sealed value has an unknown form");
		return {
			keyId: fields[1]!,
			wrapNonce: unb64(fields[2]!),
			wrapped: unb64(fields[3]!),
			nonce: unb64(fields[4]!),
			data: unb64(fields[5]!),
		};
	}

	/** The key id a sealed value was wrapped with (to find what needs rotating). */
	keyIdOf(sealed: string): string {
		return this.parts(sealed).keyId;
	}

	private unwrap(parts: ReturnType<SecretBox["parts"]>, aad: Buffer): Buffer {
		const key = this.keys.find((candidate) => candidate.id === parts.keyId);
		if (!key)
			throw new SecretBoxError(
				`the key "${parts.keyId}" this value was sealed with is not configured`,
			);
		return open(key.key, parts.wrapNonce, parts.wrapped, aad);
	}

	open(sealed: string, aad: string): string {
		const aadBytes = Buffer.from(aad, "utf8");
		const parts = this.parts(sealed);
		const dataKey = this.unwrap(parts, aadBytes);
		try {
			return open(dataKey, parts.nonce, parts.data, aadBytes).toString("utf8");
		} finally {
			dataKey.fill(0);
		}
	}

	/** The same value with its data key wrapped by the active master key. The
	 * value's own ciphertext is not touched. Returns the input when it already
	 * is. */
	rewrap(sealed: string, aad: string): string {
		const parts = this.parts(sealed);
		if (parts.keyId === this.activeKeyId) return sealed;
		const aadBytes = Buffer.from(aad, "utf8");
		const dataKey = this.unwrap(parts, aadBytes);
		const active = this.keys[0]!;
		const wrapped = seal(active.key, dataKey, aadBytes);
		dataKey.fill(0);
		return [
			VERSION,
			active.id,
			b64(wrapped.nonce),
			b64(wrapped.data),
			b64(parts.nonce),
			b64(parts.data),
		].join(".");
	}
}

/** What a sealed value is bound to. Different purposes never open each other. */
export function sealAad(
	purpose:
		| "connection-refresh"
		| "connection-access"
		| "connection-client-secret"
		| "task-secret",
	tenantId: string,
	ownerId: string,
	rowId: string,
): string {
	return `${purpose}\u0000${tenantId}\u0000${ownerId}\u0000${rowId}`;
}

/** Compares two secrets without leaking where they differ. */
export function sameSecret(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	return left.length === right.length && timingSafeEqual(left, right);
}
