import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findCanvases, isCanvasPath, withSources } from "./library-canvases.js";
import type { HostContext } from "./types.js";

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

describe("withSources", () => {
	it("finds the source of a page a project folder published", async () => {
		const home = mkdtempSync(join(tmpdir(), "home-"));
		const project = mkdtempSync(join(tmpdir(), "project-"));
		mkdirSync(join(project, ".hitchquill"), { recursive: true });
		writeFileSync(
			join(project, ".hitchquill", "artifacts.json"),
			JSON.stringify({
				version: 1,
				artifacts: {
					"pages/show.html": { artifactId: "a1", sourceSha256: "abc" },
				},
			}),
		);
		const context = {
			folders: async () => [
				{ path: home, name: "Home", home: true },
				{ path: project, name: "Project", home: false },
			],
		} as unknown as HostContext;
		const base = {
			url: "https://example.com/artifact/a1",
			title: "Show",
			visibility: "org" as const,
			version: 9,
			owner: "me",
			createdAt: "2026-12-01T00:00:00.000Z",
			updatedAt: "2026-12-01T00:00:00.000Z",
		};
		const [found, homeOwn, unknown] = await withSources(context, [
			{ ...base, id: "a1" },
			{ ...base, id: "a2", path: "mine.html" },
			{ ...base, id: "a3" },
		]);
		expect(found?.path).toBe(join(project, "pages/show.html"));
		expect(found?.sourceSha256).toBe("abc");
		expect(homeOwn?.path).toBe("mine.html");
		expect(unknown?.path).toBeUndefined();
	});
});

describe("isCanvasPath", () => {
	it("counts a page kept right in a canvases folder, as Made for you does", () => {
		expect(isCanvasPath("canvases/show.html")).toBe(true);
		expect(isCanvasPath("docs/canvases/show.htm")).toBe(true);
		expect(isCanvasPath("a/plan.canvas.tsx")).toBe(true);
		expect(isCanvasPath("canvases/_frames/sheet.html")).toBe(false);
		expect(isCanvasPath("pages/show.html")).toBe(false);
	});

	it("finds them in a checkout", async () => {
		const root = mkdtempSync(join(tmpdir(), "canvases-pages-"));
		execFileSync("git", ["init", "-q", root]);
		file(root, "canvases/show.html");
		file(root, "canvases/_frames/sheet.html");
		file(root, "pages/other.html");
		expect(await findCanvases(root)).toEqual([join("canvases", "show.html")]);
	});
});
