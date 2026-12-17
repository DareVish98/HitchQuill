import { mkdir, mkdtemp, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findFiles, globToRegExp } from "../src/glob-tool.js";

describe("glob patterns", () => {
	const matches = (pattern: string, path: string) =>
		globToRegExp(pattern).test(path);

	it("matches * within a folder and ** across folders", () => {
		expect(matches("src/*.ts", "src/a.ts")).toBe(true);
		expect(matches("src/*.ts", "src/deep/a.ts")).toBe(false);
		expect(matches("src/**/*.ts", "src/deep/er/a.ts")).toBe(true);
		expect(matches("**/a.ts", "a.ts")).toBe(true);
		expect(matches("**/a.ts", "x/y/a.ts")).toBe(true);
	});

	it("supports ?, {a,b} and [abc]", () => {
		expect(matches("a?.js", "ab.js")).toBe(true);
		expect(matches("a?.js", "a/b.js")).toBe(false);
		expect(matches("*.{ts,tsx}", "x.tsx")).toBe(true);
		expect(matches("*.{ts,tsx}", "x.js")).toBe(false);
		expect(matches("file[12].txt", "file2.txt")).toBe(true);
		expect(matches("file[!12].txt", "file2.txt")).toBe(false);
	});

	it("treats regex characters in a name literally", () => {
		expect(matches("a+b(1).ts", "a+b(1).ts")).toBe(true);
		expect(matches("a.ts", "aXts")).toBe(false);
		expect(matches("odd{brace", "odd{brace")).toBe(true);
	});
});

describe("finding files", () => {
	async function tree() {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-glob-"));
		for (const dir of ["src/a", "node_modules/x", "test"])
			await mkdir(join(root, dir), { recursive: true });
		await writeFile(join(root, "src/a/one.test.ts"), "1");
		await writeFile(join(root, "src/two.ts"), "2");
		await writeFile(join(root, "test/three.test.ts"), "3");
		await writeFile(join(root, "node_modules/x/skip.test.ts"), "4");
		const old = new Date("2026-01-01T00:00:00Z");
		await utimes(join(root, "src/two.ts"), old, old);
		return root;
	}
	const exclude = ["node_modules", ".git"];

	it("finds a name anywhere below the folder when the pattern has no slash", async () => {
		const root = await tree();
		const { matches } = await findFiles(root, "*.test.ts", {
			exclude,
			limit: 50,
		});
		expect(matches.map((m) => m.path).sort()).toEqual([
			"src/a/one.test.ts",
			"test/three.test.ts",
		]);
	});

	it("skips excluded folders and sorts newest first", async () => {
		const root = await tree();
		const { matches } = await findFiles(root, "src/**/*.ts", {
			exclude,
			limit: 50,
		});
		expect(matches.map((m) => m.path)).toEqual([
			"src/a/one.test.ts",
			"src/two.ts",
		]);
	});

	it("reports when more matched than the limit", async () => {
		const root = await tree();
		const result = await findFiles(root, "**/*.ts", { exclude, limit: 1 });
		expect(result.matches).toHaveLength(1);
		expect(result.truncated).toBe(true);
	});

	it("does not follow symbolic links out of the tree", async () => {
		const root = await tree();
		const outside = await mkdtemp(join(tmpdir(), "hitchquill-glob-outside-"));
		await writeFile(join(outside, "secret.ts"), "x");
		await symlink(outside, join(root, "link"));
		const { matches } = await findFiles(root, "secret.ts", {
			exclude,
			limit: 50,
		});
		expect(matches).toEqual([]);
	});
});
