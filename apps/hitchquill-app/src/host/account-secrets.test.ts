import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EncryptedFileStore } from "./account-secrets.js";

const cipher = (available = true) => ({
	available: () => available,
	encrypt: (plain: string) => Buffer.from(`enc:${plain}`).reverse(),
	decrypt: (data: Buffer) => Buffer.from(data).reverse().toString().slice(4),
});

describe("EncryptedFileStore", () => {
	it("keeps secrets encrypted on disk and reads them back", async () => {
		const path = join(await mkdtemp(join(tmpdir(), "hq-secrets-")), "s.json");
		const store = new EncryptedFileStore(path, cipher());
		const changes: string[] = [];
		store.onDidChange(({ key }) => changes.push(key));
		await store.store("token", "secret-value");
		expect(await readFile(path, "utf8")).not.toContain("secret-value");
		expect(await new EncryptedFileStore(path, cipher()).get("token")).toBe(
			"secret-value",
		);
		await store.delete("token");
		expect(await store.get("token")).toBeUndefined();
		expect(changes).toEqual(["token", "token"]);
	});

	it("never writes a secret without OS encryption", async () => {
		const path = join(await mkdtemp(join(tmpdir(), "hq-secrets-")), "s.json");
		const store = new EncryptedFileStore(path, cipher(false));
		await expect(store.store("token", "x")).rejects.toThrow("not available");
		await expect(readFile(path, "utf8")).rejects.toThrow();
	});
});
