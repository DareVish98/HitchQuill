import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	parseSecretKeys,
	SecretBox,
	SecretBoxError,
	sealAad,
} from "./secret-box.js";

const key = () => randomBytes(32).toString("base64");

describe("secret box", () => {
	it("seals and opens, and a sealed value is not the text", () => {
		const box = new SecretBox(parseSecretKeys(`k1:${key()}`));
		const aad = sealAad("task-secret", "t", "alice", "row");
		const sealed = box.seal("sk-live-123", aad);
		expect(sealed).not.toContain("sk-live-123");
		expect(sealed.startsWith("v1.k1.")).toBe(true);
		expect(box.open(sealed, aad)).toBe("sk-live-123");
		// Sealing twice gives different bytes (fresh data key and nonces).
		expect(box.seal("sk-live-123", aad)).not.toBe(sealed);
	});

	it("does not open under another row, owner, tenant or purpose", () => {
		const box = new SecretBox(parseSecretKeys(`k1:${key()}`));
		const sealed = box.seal("x", sealAad("task-secret", "t", "alice", "row"));
		for (const other of [
			sealAad("task-secret", "t", "mallory", "row"),
			sealAad("task-secret", "t2", "alice", "row"),
			sealAad("task-secret", "t", "alice", "other-row"),
			sealAad("connection-refresh", "t", "alice", "row"),
		])
			expect(() => box.open(sealed, other)).toThrow(SecretBoxError);
	});

	it("refuses changed bytes", () => {
		const box = new SecretBox(parseSecretKeys(`k1:${key()}`));
		const aad = sealAad("task-secret", "t", "a", "r");
		const parts = box.seal("hello", aad).split(".");
		const data = Buffer.from(parts[5] as string, "base64url");
		data[0] = (data[0] as number) ^ 1;
		parts[5] = data.toString("base64url");
		expect(() => box.open(parts.join("."), aad)).toThrow(SecretBoxError);
		expect(() => box.open("nonsense", aad)).toThrow(SecretBoxError);
	});

	it("rotates the master key without touching the value, and the old key can go once nothing uses it", () => {
		const oldKey = key();
		const newKey = key();
		const before = new SecretBox(parseSecretKeys(`old:${oldKey}`));
		const aad = sealAad("connection-refresh", "t", "a", "c1");
		const sealed = before.seal("refresh-token", aad);
		// Rotation: the new key first, the old one still listed to read with.
		const during = new SecretBox(
			parseSecretKeys(`new:${newKey},old:${oldKey}`),
		);
		expect(during.open(sealed, aad)).toBe("refresh-token");
		expect(during.keyIdOf(sealed)).toBe("old");
		const rewrapped = during.rewrap(sealed, aad);
		expect(during.keyIdOf(rewrapped)).toBe("new");
		// The ciphertext part (nonce + data) is unchanged: only the key wrap moved.
		expect(rewrapped.split(".").slice(4)).toEqual(sealed.split(".").slice(4));
		expect(during.rewrap(rewrapped, aad)).toBe(rewrapped);
		// With the old key removed, the re-wrapped value still opens; the old does not.
		const after = new SecretBox(parseSecretKeys(`new:${newKey}`));
		expect(after.open(rewrapped, aad)).toBe("refresh-token");
		expect(() => after.open(sealed, aad)).toThrow(/not configured/);
	});

	it("rejects badly formed key configuration, and has no box without a key", () => {
		expect(parseSecretKeys(undefined)).toEqual([]);
		expect(SecretBox.fromEnv({})).toBeUndefined();
		expect(() => parseSecretKeys("nocolon")).toThrow(SecretBoxError);
		expect(() => parseSecretKeys("k:AAAA")).toThrow(/32 bytes/);
		expect(() => parseSecretKeys(`k:${key()},k:${key()}`)).toThrow(/repeated/);
		expect(() => new SecretBox([])).toThrow(SecretBoxError);
		expect(
			SecretBox.fromEnv({ HITCHQUILL_SECRET_KEYS: `a:${key()}` }),
		).toBeDefined();
	});
});
