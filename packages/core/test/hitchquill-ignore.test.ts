import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ensureHitchQuillIgnored } from "../src/index.js";

it("keeps .hitchquill out of git status in a checkout, and leaves other folders alone", async () => {
	const repo = mkdtempSync(join(tmpdir(), "hitchquill-ignore-"));
	execFileSync("git", ["init", "-q"], { cwd: repo });
	await ensureHitchQuillIgnored(repo);
	writeFileSync(join(repo, ".hitchquill", "plans.md"), "plan");
	expect(
		execFileSync("git", ["status", "--porcelain"], { cwd: repo }).toString(),
	).toBe("");

	const custom = mkdtempSync(join(tmpdir(), "hitchquill-ignore-"));
	mkdirSync(join(custom, ".git"));
	mkdirSync(join(custom, ".hitchquill"));
	writeFileSync(join(custom, ".hitchquill", ".gitignore"), "mine\n");
	await ensureHitchQuillIgnored(custom);
	expect(readFileSync(join(custom, ".hitchquill", ".gitignore"), "utf8")).toBe(
		"mine\n",
	);

	const plain = mkdtempSync(join(tmpdir(), "hitchquill-ignore-"));
	await ensureHitchQuillIgnored(plain);
	expect(() =>
		readFileSync(join(plain, ".hitchquill", ".gitignore")),
	).toThrow();
});
