import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectProjectKnowledge } from "../src/projectKnowledge.js";

describe("project knowledge retrieval", () => {
	it("loads only matching guidance, ranked and bounded, with staleness noted", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-knowledge-"));
		await mkdir(join(root, ".hitchquill"));
		await writeFile(
			join(root, "switchboard.md"),
			"---\ntitle: Switchboard\n---\nSwitchboard setup",
		);
		await writeFile(join(root, "testing.md"), "Run focused tests");
		await writeFile(join(root, "unrelated.md"), "Unrelated details");
		await writeFile(
			join(root, ".hitchquill", "knowledge.json"),
			JSON.stringify([
				{ path: "testing.md", triggers: ["testing"], reviewedAt: "2026-01-01" },
				{
					path: "switchboard.md",
					triggers: ["switchboard setup"],
					reviewedAt: "2026-10-01",
				},
				{ path: "unrelated.md", triggers: ["deployment"] },
			]),
		);
		const matches = await selectProjectKnowledge(
			root,
			"Review Switchboard setup and testing",
			new Date("2026-10-09"),
		);
		expect(matches.map((item) => item.path)).toEqual([
			"switchboard.md",
			"testing.md",
		]);
		expect(matches.map((item) => item.stale)).toEqual([false, true]);
		expect(matches[0]?.content).toBe("Switchboard setup");
		expect(await selectProjectKnowledge(root, "unrelated prompt")).toEqual([]);
	});

	it("does not read parent paths or symlinks outside the workspace", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-knowledge-safe-"));
		const outside = await mkdtemp(
			join(tmpdir(), "hitchquill-knowledge-outside-"),
		);
		await mkdir(join(root, ".hitchquill"));
		await writeFile(join(outside, "secret.md"), "not for context");
		await symlink(join(outside, "secret.md"), join(root, "linked.md"));
		await writeFile(
			join(root, ".hitchquill", "knowledge.json"),
			JSON.stringify([
				{ path: "../secret.md", triggers: ["secret"] },
				{ path: "linked.md", triggers: ["secret"] },
			]),
		);
		expect(await selectProjectKnowledge(root, "secret")).toEqual([]);
	});

	it("does not follow a knowledge manifest symlink outside the workspace", async () => {
		const root = await mkdtemp(
			join(tmpdir(), "hitchquill-knowledge-manifest-"),
		);
		const outside = await mkdtemp(
			join(tmpdir(), "hitchquill-knowledge-external-"),
		);
		await mkdir(join(root, ".hitchquill"));
		await writeFile(join(root, "guide.md"), "Should not load");
		await writeFile(
			join(outside, "knowledge.json"),
			JSON.stringify([{ path: "guide.md", triggers: ["secret"] }]),
		);
		await symlink(
			join(outside, "knowledge.json"),
			join(root, ".hitchquill", "knowledge.json"),
		);
		expect(await selectProjectKnowledge(root, "secret")).toEqual([]);
	});

	it("ignores malformed or oversized manifests and missing documents", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-knowledge-invalid-"));
		await mkdir(join(root, ".hitchquill"));
		const manifest = join(root, ".hitchquill", "knowledge.json");
		await writeFile(manifest, "not json");
		expect(await selectProjectKnowledge(root, "testing")).toEqual([]);
		await writeFile(
			manifest,
			JSON.stringify([{ path: "gone.md", triggers: ["testing"] }]),
		);
		expect(await selectProjectKnowledge(root, "testing")).toEqual([]);
		await writeFile(manifest, "x".repeat(32_001));
		expect(await selectProjectKnowledge(root, "testing")).toEqual([]);
	});
});
