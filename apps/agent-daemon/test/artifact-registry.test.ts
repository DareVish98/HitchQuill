import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactRegistry } from "../src/artifacts.js";

const entry = (artifactId: string) => ({
	artifactId,
	serverUrl: "https://hitchquill.example.com",
	url: `https://hitchquill.example.com/artifact/${artifactId}`,
	version: 1,
	visibility: "private" as const,
	publishedAt: "2026-10-23T00:00:00.000Z",
	digest: "d",
});

describe("artifact registry", () => {
	it("keeps an unreadable registry aside instead of silently replacing it", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-registry-"));
		const path = join(root, "artifacts.json");
		await writeFile(path, "{ not json");
		const registry = new ArtifactRegistry(path);
		await registry.set("a.canvas.tsx", entry("one") as never);
		const files = await readdir(root);
		const backup = files.find((name) =>
			name.startsWith("artifacts.json.unreadable-"),
		);
		expect(backup).toBeDefined();
		expect(await readFile(join(root, backup as string), "utf8")).toBe(
			"{ not json",
		);
	});

	it("fails an update when the registry can't be read, leaving it intact", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-registry-"));
		const path = join(root, "artifacts.json");
		// A directory where the file should be: reading fails with EISDIR.
		await mkdir(path);
		const registry = new ArtifactRegistry(path);
		await expect(
			registry.set("a.canvas.tsx", entry("one") as never),
		).rejects.toThrow();
		expect(
			await registry.get("a.canvas.tsx", "https://hitchquill.example.com"),
		).toBeUndefined();
	});
});
