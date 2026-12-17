import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitInfoArgs, runGitInfo } from "../src/git-info.js";

const git = (cwd: string, ...args: string[]) =>
	execFileSync(
		"git",
		["-c", "user.name=T", "-c", "user.email=t@example.com", ...args],
		{ cwd, stdio: "pipe" },
	);

async function repo() {
	const dir = await mkdtemp(join(tmpdir(), "hitchquill-git-info-"));
	git(dir, "init", "-q", "-b", "main");
	await writeFile(join(dir, "a.txt"), "one\n");
	git(dir, "add", "a.txt");
	git(dir, "commit", "-q", "-m", "first");
	await writeFile(join(dir, "a.txt"), "one\ntwo\n");
	return dir;
}

describe("git arguments", () => {
	it("builds fixed shapes and puts a path after --", () => {
		expect(gitInfoArgs({ action: "status", limit: 20 })).toContain("--short");
		const diff = gitInfoArgs({
			action: "diff",
			ref: "main",
			path: "src/a.ts",
			staged: true,
			limit: 20,
		});
		expect(diff.slice(-3)).toEqual(["main", "--", "src/a.ts"]);
		expect(diff).toContain("--staged");
		expect(diff).toContain("--no-ext-diff");
		expect(gitInfoArgs({ action: "log", limit: 500 })).toContain("100");
	});

	it("refuses options and odd characters in a ref", () => {
		for (const ref of ["--output=/tmp/x", "-p", "a b", "a;rm", "$(x)", "a\nb"])
			expect(() => gitInfoArgs({ action: "log", ref, limit: 5 })).toThrow(
				/not a branch/,
			);
		expect(() =>
			gitInfoArgs({ action: "log", ref: "origin/main~2", limit: 5 }),
		).not.toThrow();
		expect(() =>
			gitInfoArgs({ action: "show", ref: "HEAD@{1}", limit: 5 }),
		).not.toThrow();
	});

	it("keeps a path that looks like an option after --", () => {
		const args = gitInfoArgs({ action: "diff", path: "--evil", limit: 5 });
		expect(args.slice(-2)).toEqual(["--", "--evil"]);
	});
});

describe("searching with git grep", () => {
	it("builds a fixed shape with the pattern after -e", () => {
		const args = gitInfoArgs({
			action: "grep",
			pattern: "--help",
			ref: "main",
			path: "src",
			ignoreCase: true,
			context: 2,
			limit: 20,
		});
		expect(args).toEqual([
			"grep",
			"--no-color",
			"-n",
			"-I",
			"-E",
			"-i",
			"-C",
			"2",
			"-e",
			"--help",
			"main",
			"--",
			"src",
		]);
		expect(
			gitInfoArgs({ action: "grep", pattern: "a.b", fixed: true, limit: 5 }),
		).toContain("-F");
		expect(() => gitInfoArgs({ action: "grep", limit: 5 })).toThrow(
			/needs a pattern/,
		);
	});

	it("finds matches with line numbers, and says so when there are none", async () => {
		const dir = await repo();
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "two");
		const found = await runGitInfo(dir, {
			action: "grep",
			pattern: "tw[o]",
			limit: 20,
		});
		expect(found).toMatch(/a\.txt:2:two/);
		expect(
			await runGitInfo(dir, {
				action: "grep",
				pattern: "nope-nope",
				limit: 20,
			}),
		).toBe("(no matches)");
		expect(
			await runGitInfo(dir, {
				action: "grep",
				pattern: "TWO",
				ignoreCase: true,
				limit: 20,
			}),
		).toMatch(/two/);
		// A pattern that looks like an option is searched for, not obeyed.
		expect(
			await runGitInfo(dir, {
				action: "grep",
				pattern: "--output=/tmp/x",
				limit: 20,
			}),
		).toBe("(no matches)");
	});

	it("searches an older commit, not just the working tree", async () => {
		const dir = await repo();
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "two");
		expect(
			await runGitInfo(dir, {
				action: "grep",
				pattern: "two",
				ref: "HEAD~1",
				limit: 20,
			}),
		).toBe("(no matches)");
		expect(
			await runGitInfo(dir, {
				action: "grep",
				pattern: "two",
				ref: "HEAD",
				limit: 20,
			}),
		).toMatch(/two/);
	});
});

describe("asking git", () => {
	it("reports status, the working diff and history", async () => {
		const dir = await repo();
		expect(await runGitInfo(dir, { action: "status", limit: 20 })).toMatch(
			/## main[\s\S]*a\.txt/,
		);
		const diff = await runGitInfo(dir, { action: "diff", limit: 20 });
		expect(diff).toContain("+two");
		expect(await runGitInfo(dir, { action: "log", limit: 5 })).toMatch(/first/);
		expect(await runGitInfo(dir, { action: "branches", limit: 5 })).toMatch(
			/main/,
		);
		expect(await runGitInfo(dir, { action: "show", limit: 5 })).toMatch(
			/first/,
		);
	});

	it("says so when there is nothing, and explains a failure briefly", async () => {
		const dir = await repo();
		git(dir, "checkout", "-q", "--", "a.txt");
		expect(await runGitInfo(dir, { action: "diff", limit: 20 })).toBe(
			"(nothing to show)",
		);
		await expect(
			runGitInfo(dir, { action: "show", ref: "no-such-ref", limit: 5 }),
		).rejects.toThrow(/git show failed/);
		await expect(
			runGitInfo(tmpdir(), { action: "status", limit: 5 }),
		).rejects.toThrow(/git status failed/);
	});
});
