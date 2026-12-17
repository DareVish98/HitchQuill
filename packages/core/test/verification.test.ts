import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AffectedVerificationPlanner } from "../src/index.js";

describe("affected verification planner", () => {
	it("selects direct and dependent package checks deterministically", async () => {
		const root = await mkdtemp(join(tmpdir(), "hitchquill-verify-"));
		await mkdir(join(root, "packages", "a"), { recursive: true });
		await mkdir(join(root, "packages", "b"), { recursive: true });
		await writeFile(
			join(root, "package.json"),
			JSON.stringify({ name: "root", scripts: { lint: "biome check ." } }),
		);
		await writeFile(
			join(root, "packages", "a", "package.json"),
			JSON.stringify({
				name: "@test/a",
				scripts: { test: "vitest", typecheck: "tsc" },
			}),
		);
		await writeFile(
			join(root, "packages", "b", "package.json"),
			JSON.stringify({
				name: "@test/b",
				dependencies: { "@test/a": "workspace:*" },
				scripts: { test: "vitest" },
			}),
		);
		await writeFile(
			join(root, "packages", "a", "index.ts"),
			"export const a = 1;\n",
		);
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["add", "."], { cwd: root });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"-qm",
				"base",
			],
			{ cwd: root },
		);
		await writeFile(
			join(root, "packages", "a", "index.ts"),
			"export const a = 2;\n",
		);

		const first = await new AffectedVerificationPlanner(root).plan("HEAD");
		const second = await new AffectedVerificationPlanner(root).plan("HEAD");

		expect(first).toEqual(second);
		expect(first.changedFiles).toEqual(["packages/a/index.ts"]);
		expect(first.checks.map((check) => check.id)).toEqual([
			"@test/a:typecheck",
			"@test/a:test",
			"@test/b:test",
		]);
		expect(first.checks[0]?.reason).toContain("changed file");
		expect(first.checks[2]?.reason).toContain("depends on");
	});
});
