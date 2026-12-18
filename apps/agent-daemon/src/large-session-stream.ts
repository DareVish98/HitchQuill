import { createDecipheriv } from "node:crypto";
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { JSONParser } from "@streamparser/json";

export type SessionStreamValue =
	| { kind: "field"; name: string; value: unknown }
	| { kind: "message"; value: unknown }
	| { kind: "compaction"; value: unknown };

type EncryptedHeader = {
	start: number;
	iv: Buffer;
	tag: Buffer;
};

async function encryptedHeader(
	path: string,
): Promise<EncryptedHeader | undefined> {
	const file = await open(path, "r");
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		const prefix = buffer.toString("ascii", 0, bytesRead);
		if (
			!/"format"\s*:\s*"(?:hitchquill|tandem)-encrypted-session-store"/.test(
				prefix,
			)
		)
			return undefined;
		const ciphertext = /"ciphertext"\s*:\s*"/.exec(prefix);
		const iv = /"iv"\s*:\s*"([A-Za-z0-9+/=]+)"/.exec(prefix);
		const tag = /"authTag"\s*:\s*"([A-Za-z0-9+/=]+)"/.exec(prefix);
		if (!ciphertext || !iv?.[1] || !tag?.[1]) {
			throw new Error("encrypted session header is incomplete");
		}
		return {
			start: ciphertext.index + ciphertext[0].length,
			iv: Buffer.from(iv[1], "base64"),
			tag: Buffer.from(tag[1], "base64"),
		};
	} finally {
		await file.close();
	}
}

/** Decrypt twice: the first pass verifies the GCM tag without retaining or
 * persisting plaintext. Only then may the second pass feed the JSON parser.
 * No unencrypted history is ever written to disk. */
async function* plaintextChunks(
	path: string,
	key: Buffer | undefined,
	header: EncryptedHeader | undefined,
	verifyOnly: boolean,
): AsyncGenerator<Buffer> {
	if (!header) {
		for await (const chunk of createReadStream(path, {
			highWaterMark: 1024 * 1024,
		})) {
			if (!verifyOnly) yield chunk as Buffer;
		}
		return;
	}
	if (!key) throw new Error("encrypted history key is unavailable");
	const decipher = createDecipheriv("aes-256-gcm", key, header.iv);
	decipher.setAuthTag(header.tag);
	let carry = "";
	let finished = false;
	const stream = createReadStream(path, {
		start: header.start,
		highWaterMark: 1024 * 1024,
	});
	try {
		for await (const chunk of stream) {
			const encoded = (chunk as Buffer).toString("ascii");
			const quote = encoded.indexOf('"');
			const data = carry + (quote < 0 ? encoded : encoded.slice(0, quote));
			const aligned = data.length - (data.length % 4);
			if (aligned > 0) {
				const plain = decipher.update(
					Buffer.from(data.slice(0, aligned), "base64"),
				);
				if (!verifyOnly && plain.length) yield plain;
			}
			carry = data.slice(aligned);
			if (quote >= 0) {
				finished = true;
				break;
			}
		}
	} finally {
		stream.destroy();
	}
	if (!finished || carry.length)
		throw new Error("encrypted session ciphertext is incomplete");
	const final = decipher.final();
	if (!verifyOnly && final.length) yield final;
}

/** Emit only selected session fields and individual array elements; the full
 * transcript/compaction arrays are never assembled in JS memory. */
export async function* streamLargeSession(
	path: string,
	key: Buffer | undefined,
	fieldNames: string[],
): AsyncGenerator<SessionStreamValue> {
	const header = await encryptedHeader(path);
	if (header) {
		for await (const _ of plaintextChunks(path, key, header, true)) {
			// Authentication pass intentionally discards all plaintext.
		}
	}
	const paths = fieldNames.flatMap((name) => [
		`$.session.${name}`,
		`$.${name}`,
	]);
	paths.push(
		"$.session.messages.*",
		"$.messages.*",
		"$.session.compactions.*",
		"$.compactions.*",
	);
	const parser = new JSONParser({
		paths,
		keepStack: false,
		stringBufferSize: 64 * 1024,
	});
	const ready: SessionStreamValue[] = [];
	parser.onValue = ({ value, key: itemKey, stack }) => {
		const parent = stack.at(-1)?.key;
		if (parent === "messages" && typeof itemKey === "number") {
			ready.push({ kind: "message", value });
		} else if (parent === "compactions" && typeof itemKey === "number") {
			ready.push({ kind: "compaction", value });
		} else if (typeof itemKey === "string") {
			ready.push({ kind: "field", name: itemKey, value });
		}
	};
	for await (const chunk of plaintextChunks(path, key, header, false)) {
		parser.write(chunk);
		for (const value of ready) yield value;
		ready.length = 0;
	}
	if (!parser.isEnded) parser.end();
	for (const value of ready) yield value;
}
