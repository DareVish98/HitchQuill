import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	assertEditablePath,
	makeDirectory,
	movePath,
	TRASH_DIRECTORY,
	trashPath,
} from "../src/file-ops.js";

const root = () => mkdtemp(join(tmpdir(), "hitchquill-file-ops-"));
const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

describe("moving", () => {
	it("renames a file and creates the destination's folders", async () => {
		const dir = await root();
		await writeFile(join(dir, "a.txt"), "hello");
		await movePath(join(dir, "a.txt"), join(dir, "new/deep/b.txt"));
		expect(await readFile(join(dir, "new/deep/b.txt"), "utf8")).toBe("hello");
		expect(await exists(join(dir, "a.txt"))).toBe(false);
	});

	it("never overwrites", async () => {
		const dir = await root();
		await writeFile(join(dir, "a.txt"), "a");
		await writeFile(join(dir, "b.txt"), "b");
		await expect(
			movePath(join(dir, "a.txt"), join(dir, "b.txt")),
		).rejects.toThrow(/already exists/);
		expect(await readFile(join(dir, "b.txt"), "utf8")).toBe("b");
	});

	it("refuses a missing source and a move into itself", async () => {
		const dir = await root();
		await mkdir(join(dir, "f"));
		await expect(movePath(join(dir, "none"), join(dir, "x"))).rejects.toThrow(
			/nothing at/,
		);
		await expect(
			movePath(join(dir, "f"), join(dir, "f/inside")),
		).rejects.toThrow(/into itself/);
	});
});

describe("deleting", () => {
	it("moves to the trash, keeping the path, and the content survives", async () => {
		const dir = await root();
		await mkdir(join(dir, "src"));
		await writeFile(join(dir, "src/old.ts"), "keep me");
		const { trashedTo } = await trashPath(
			dir,
			join(dir, "src/old.ts"),
			new Date("2026-11-07T10:00:00Z"),
		);
		expect(trashedTo).toBe(
			join(dir, TRASH_DIRECTORY, "2026-11-07T10-00-00-000Z", "src/old.ts"),
		);
		expect(await readFile(trashedTo, "utf8")).toBe("keep me");
		expect(await exists(join(dir, "src/old.ts"))).toBe(false);
	});

	it("trashes a whole folder", async () => {
		const dir = await root();
		await mkdir(join(dir, "gone/inner"), { recursive: true });
		await writeFile(join(dir, "gone/inner/f.txt"), "x");
		const { trashedTo } = await trashPath(dir, join(dir, "gone"));
		expect(await readFile(join(trashedTo, "inner/f.txt"), "utf8")).toBe("x");
	});
});

describe("making folders and protecting paths", () => {
	it("creates missing parents and reports whether it did anything", async () => {
		const dir = await root();
		expect(await makeDirectory(join(dir, "a/b/c"))).toEqual({ created: true });
		expect(await makeDirectory(join(dir, "a/b/c"))).toEqual({ created: false });
		await writeFile(join(dir, "file"), "x");
		await expect(makeDirectory(join(dir, "file"))).rejects.toThrow(/is a file/);
	});

	it("never touches the workspace, git data or the trash", () => {
		const base = "/work/repo";
		expect(() => assertEditablePath(base, "/work/repo")).toThrow(
			/workspace folder/,
		);
		expect(() => assertEditablePath(base, "/work/repo/.git")).toThrow(/git/);
		expect(() => assertEditablePath(base, "/work/repo/.git/hooks/x")).toThrow(
			/git/,
		);
		expect(() =>
			assertEditablePath(base, "/work/repo/.hitchquill/trash/2026/x"),
		).toThrow(/trash/);
		expect(() => assertEditablePath(base, "/work/repo/src/a.ts")).not.toThrow();
	});
});
