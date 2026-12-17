import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	adoptLegacyEnv,
	migrateLegacyDir,
	migrateLegacyStateFolder,
} from "./legacy.js";

describe("adoptLegacyEnv", () => {
	it("copies TANDEM_* to HITCHQUILL_* only when the new name is unset", () => {
		const env: NodeJS.ProcessEnv = {
			TANDEM_TOOLSET: "full",
			TANDEM_LOCAL_ONLY: "1",
			HITCHQUILL_LOCAL_ONLY: "",
			PATH: "/bin",
		};
		expect(adoptLegacyEnv(env)).toEqual(["HITCHQUILL_TOOLSET"]);
		expect(env.HITCHQUILL_TOOLSET).toBe("full");
		expect(env.HITCHQUILL_LOCAL_ONLY).toBe("");
		expect(env.PATH).toBe("/bin");
	});
});

describe("migrateLegacyStateFolder", () => {
	const fixture = () => {
		const root = mkdtempSync(join(tmpdir(), "hq-legacy-"));
		mkdirSync(join(root, ".tandem", "sessions"), { recursive: true });
		mkdirSync(join(root, ".tandem", "trash", "1"), { recursive: true });
		writeFileSync(join(root, ".tandem", "MEMORY.md"), "remember this");
		writeFileSync(join(root, ".tandem", "sessions", "a.json"), "{}");
		writeFileSync(join(root, ".tandem", "trash", "1", "old.txt"), "gone");
		return root;
	};

	it("copies .tandem to .hitchquill once, leaves the old folder, skips trash", () => {
		const root = fixture();
		expect(migrateLegacyStateFolder(root)).toBe(true);
		expect(readFileSync(join(root, ".hitchquill", "MEMORY.md"), "utf8")).toBe(
			"remember this",
		);
		expect(existsSync(join(root, ".hitchquill", "sessions", "a.json"))).toBe(
			true,
		);
		expect(existsSync(join(root, ".hitchquill", "trash"))).toBe(false);
		expect(existsSync(join(root, ".hitchquill", ".migrated-from-tandem"))).toBe(
			true,
		);
		expect(existsSync(join(root, ".tandem", "MEMORY.md"))).toBe(true);
		expect(migrateLegacyStateFolder(root)).toBe(false);
	});

	it("never touches a .hitchquill folder that already has content", () => {
		const root = fixture();
		mkdirSync(join(root, ".hitchquill"));
		writeFileSync(join(root, ".hitchquill", "MEMORY.md"), "mine");
		expect(migrateLegacyStateFolder(root)).toBe(false);
		expect(readFileSync(join(root, ".hitchquill", "MEMORY.md"), "utf8")).toBe(
			"mine",
		);
	});

	it("does nothing without a legacy folder", () => {
		const root = mkdtempSync(join(tmpdir(), "hq-legacy-"));
		expect(migrateLegacyDir(join(root, "new"), join(root, "old"))).toBe(false);
		expect(existsSync(join(root, "new"))).toBe(false);
	});
});
