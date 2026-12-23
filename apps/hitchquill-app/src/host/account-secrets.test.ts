import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_TRIES, PrivateFileStore } from "./account-secrets.js";

const encrypt = (plain: string) =>
	Buffer.from(`enc:${plain}`).reverse().toString("base64");

/** The keychain an earlier build used, counting how often it is asked. */
function keychain({ refuse = false, hang = false } = {}) {
	const asked: string[] = [];
	return {
		asked,
		available: async () => true,
		decrypt: async (data: Buffer) => {
			asked.push(data.toString("base64"));
			if (hang) return new Promise<string>(() => {});
			if (refuse) throw new Error("User canceled");
			return Buffer.from(data).reverse().toString().slice(4);
		},
	};
}

const file = async () =>
	join(await mkdtemp(join(tmpdir(), "hq-secrets-")), "s.json");

describe("PrivateFileStore", () => {
	it("keeps secrets in a file only the user can read, never the keychain", async () => {
		const path = await file();
		const legacy = keychain();
		const store = new PrivateFileStore(path, legacy);
		const changes: string[] = [];
		store.onDidChange(({ key }) => changes.push(key));
		await store.store("token", "secret-value");
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(await new PrivateFileStore(path, legacy).get("token")).toBe(
			"secret-value",
		);
		await store.delete("token");
		expect(await store.get("token")).toBeUndefined();
		expect(changes).toEqual(["token", "token"]);
		expect(legacy.asked).toEqual([]);
	});

	it("takes an earlier build's encrypted file over once", async () => {
		const path = await file();
		await writeFile(
			path,
			JSON.stringify({ azure: encrypt("a-token"), db: encrypt("d-token") }),
		);
		const legacy = keychain();
		const store = new PrivateFileStore(path, legacy);
		expect(await store.get("azure")).toBe("a-token");
		expect(await store.get("db")).toBe("d-token");
		expect(legacy.asked).toHaveLength(2);
		const saved = JSON.parse(await readFile(path, "utf8"));
		expect(saved).toEqual({
			version: 2,
			values: { azure: "a-token", db: "d-token" },
		});
		const again = keychain();
		expect(await new PrivateFileStore(path, again).get("azure")).toBe(
			"a-token",
		);
		expect(again.asked).toEqual([]);
	});

	it("tries a refused keychain again next start, then gives up", async () => {
		const path = await file();
		await writeFile(path, JSON.stringify({ azure: encrypt("a-token") }));
		for (let start = 1; start <= LEGACY_TRIES; start++) {
			const store = new PrivateFileStore(path, keychain({ refuse: true }));
			expect(await store.get("azure")).toBeUndefined();
		}
		const last = keychain();
		expect(await new PrivateFileStore(path, last).get("azure")).toBeUndefined();
		expect(last.asked).toEqual([]);
	});

	it("does not hold a read up while a prompt goes unanswered", async () => {
		const path = await file();
		await writeFile(path, JSON.stringify({ azure: encrypt("a-token") }));
		const store = new PrivateFileStore(path, keychain({ hang: true }), 20);
		expect(await store.get("azure")).toBeUndefined();
		await store.store("other", "x");
		expect(await store.get("other")).toBe("x");
		// The try was counted even though nobody answered.
		expect(JSON.parse(await readFile(path, "utf8")).legacyTries).toBe(1);
	});

	it("a value saved during the carry-over wins over the old one", async () => {
		const path = await file();
		await writeFile(path, JSON.stringify({ azure: encrypt("old") }));
		const store = new PrivateFileStore(path, keychain());
		await store.store("azure", "new");
		expect(await store.get("azure")).toBe("new");
		expect(await new PrivateFileStore(path).get("azure")).toBe("new");
	});
});

describe("carry-over wait", () => {
	it("gives up before the credential broker's 20 s limit", async () => {
		const { LEGACY_WAIT_MS } = await import("./account-secrets.js");
		expect(LEGACY_WAIT_MS).toBeLessThan(20_000);
	});
});
