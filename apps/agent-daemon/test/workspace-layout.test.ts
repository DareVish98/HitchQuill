import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workspaceLayout } from "../src/workspace-layout.js";

describe("workspace layout", () => {
	it("outlines two levels and leaves out hidden and dependency folders", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-layout-"));
		await mkdir(join(root, "src"));
		await mkdir(join(root, "node_modules"));
		await mkdir(join(root, ".git"));
		await writeFile(join(root, "src", "a.ts"), "");
		await writeFile(join(root, "src", "b.ts"), "");
		await writeFile(join(root, "package.json"), "{}");
		expect(await workspaceLayout(root)).toBe(
			["package.json", "src/", "  a.ts", "  b.ts"].join("\n"),
		);
	});

	it("shortens a crowded folder and survives a missing one", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-layout-"));
		await mkdir(join(root, "many"));
		for (let index = 0; index < 20; index++)
			await writeFile(
				join(root, "many", `f${String(index).padStart(2, "0")}`),
				"",
			);
		const text = await workspaceLayout(root);
		expect(text).toContain("  … 8 more");
		expect(await workspaceLayout(join(root, "nope"))).toBe("");
	});
});
