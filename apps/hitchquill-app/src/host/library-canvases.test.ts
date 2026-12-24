import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findCanvases } from "./library-canvases.js";

function file(root: string, path: string): void {
	mkdirSync(join(root, path, ".."), { recursive: true });
	writeFileSync(join(root, path), "<html></html>");
}

describe("findCanvases", () => {
	it("walks a folder, skipping build folders, worktrees and named folders", async () => {
		const root = mkdtempSync(join(tmpdir(), "canvases-"));
		file(root, "a/one.canvas.html");
		file(root, "node_modules/x/two.canvas.html");
		file(root, "worktrees/w/three.canvas.html");
		file(root, "Library/four.canvas.html");
		file(root, ".hitchquill/canvases/five.canvas.tsx");
		expect(await findCanvases(root, { skip: ["Library"] })).toEqual([
			join(".hitchquill", "canvases", "five.canvas.tsx"),
			join("a", "one.canvas.html"),
		]);
	});

	it("asks git in a checkout, and still finds the ignored .hitchquill folder", async () => {
		const root = mkdtempSync(join(tmpdir(), "canvases-git-"));
		execFileSync("git", ["init", "-q", root]);
		writeFileSync(join(root, ".gitignore"), ".hitchquill/\nignored/\n");
		file(root, "docs/plan.canvas.html");
		file(root, "ignored/old.canvas.html");
		file(root, ".hitchquill/canvases/made.canvas.tsx");
		expect(await findCanvases(root)).toEqual([
			join(".hitchquill", "canvases", "made.canvas.tsx"),
			join("docs", "plan.canvas.html"),
		]);
	});
});
