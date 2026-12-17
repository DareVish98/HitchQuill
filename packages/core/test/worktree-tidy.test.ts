import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WorktreeManager } from "../src/index.js";

/* Finished task worktrees were never removed: one chat folder held 131 of them
 * (about 76 GB). tidy() removes the unused, clean ones and nothing else. */

async function repository() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-tidy-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	await writeFile(join(root, "README.md"), "base\n");
	git("add", "README.md");
	git("commit", "-qm", "initial");
	return { root, git, worktrees: new WorktreeManager(root) };
}

const DAY = 86_400_000;
const later = () => Date.now() + 30 * DAY;

describe("tidying finished task folders", () => {
	it("removes an old clean folder and its merged branch", async () => {
		const { git, worktrees } = await repository();
		const path = await worktrees.create("task-old");
		const result = await worktrees.tidy({ olderThanMs: 7 * DAY, now: later() });
		expect(result.removed).toHaveLength(1);
		expect(existsSync(path)).toBe(false);
		expect(git("branch", "--list", "hitchquill/*").trim()).toBe("");
	});

	it("keeps a folder that is newer than the cut-off", async () => {
		const { worktrees } = await repository();
		const path = await worktrees.create("task-new");
		const result = await worktrees.tidy({ olderThanMs: 7 * DAY });
		expect(result).toEqual({ removed: [], kept: 1 });
		expect(existsSync(path)).toBe(true);
	});

	it("keeps a folder with uncommitted work, including a new file", async () => {
		const { worktrees } = await repository();
		const edited = await worktrees.create("task-edited");
		await writeFile(join(edited, "README.md"), "changed\n");
		const added = await worktrees.create("task-added");
		await writeFile(join(added, "notes.txt"), "mine\n");
		const result = await worktrees.tidy({ olderThanMs: 0, now: later() });
		expect(result.removed).toEqual([]);
		expect(existsSync(edited) && existsSync(added)).toBe(true);
	});

	it("keeps a folder that is in use", async () => {
		const { worktrees } = await repository();
		const path = await worktrees.create("task-live");
		const result = await worktrees.tidy({
			olderThanMs: 0,
			now: later(),
			inUse: (candidate) => candidate === path,
		});
		expect(result).toEqual({ removed: [], kept: 1 });
		expect(existsSync(path)).toBe(true);
	});

	it("removes the folder of finished, committed work but keeps its branch", async () => {
		const { git, worktrees } = await repository();
		const path = await worktrees.create("task-done");
		await writeFile(join(path, "feature.txt"), "done\n");
		execFileSync("git", ["add", "feature.txt"], { cwd: path });
		execFileSync(
			"git",
			[
				"-c",
				"user.email=t@e.com",
				"-c",
				"user.name=T",
				"commit",
				"-qm",
				"work",
			],
			{ cwd: path },
		);
		const result = await worktrees.tidy({ olderThanMs: 0, now: later() });
		expect(result.removed).toHaveLength(1);
		expect(existsSync(path)).toBe(false);
		// Nothing was lost: the commit is still on its branch.
		expect(git("branch", "--list", "hitchquill/task-done").trim()).not.toBe("");
	});

	it("does nothing when there is no folder of task worktrees", async () => {
		const { worktrees } = await repository();
		expect(await worktrees.tidy({ olderThanMs: 0 })).toEqual({
			removed: [],
			kept: 0,
		});
	});
});
