import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WorktreeManager } from "../src/index.js";

/* Removing a worktree used to leave its hitchquill/<id> branch behind (a real chat
 * folder had 112 of them), and asking for the same task id again then failed
 * with "branch already exists". */

async function repository() {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-worktree-branches-"));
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

const branches = (git: (...args: string[]) => string) =>
	git("for-each-ref", "--format=%(refname:short)", "refs/heads/hitchquill")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

describe("worktree branches", () => {
	it("removing a worktree removes its branch when nothing was lost", async () => {
		const { git, worktrees } = await repository();
		const path = await worktrees.create("task");
		expect(branches(git)).toEqual(["hitchquill/task"]);
		await worktrees.remove(path);
		expect(branches(git)).toEqual([]);
		// The same task id can be used again.
		const again = await worktrees.create("task");
		expect(branches(git)).toEqual(["hitchquill/task"]);
		await worktrees.remove(again);
	});

	it("keeps a branch with work that was never merged, and gives the next worktree another name", async () => {
		const { git, worktrees } = await repository();
		const path = await worktrees.create("task");
		await writeFile(join(path, "new.txt"), "work\n");
		execFileSync("git", ["add", "new.txt"], { cwd: path });
		execFileSync("git", ["commit", "-qm", "work"], { cwd: path });
		await worktrees.remove(path);
		// Never silently throw away someone's commits.
		expect(branches(git)).toEqual(["hitchquill/task"]);
		const again = await worktrees.create("task");
		expect(branches(git).sort()).toEqual([
			"hitchquill/task",
			"hitchquill/task-2",
		]);
		expect(
			execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
				cwd: again,
				encoding: "utf8",
			}).trim(),
		).toBe("hitchquill/task-2");
		await worktrees.remove(again);
	});

	it("deletes unmerged work only when told to discard it", async () => {
		const { git, worktrees } = await repository();
		const path = await worktrees.create("task");
		await writeFile(join(path, "new.txt"), "work\n");
		execFileSync("git", ["add", "new.txt"], { cwd: path });
		execFileSync("git", ["commit", "-qm", "work"], { cwd: path });
		await worktrees.remove(path, { discard: true });
		expect(branches(git)).toEqual([]);
	});

	it("a branch left behind by an old version is cleared when its commits are already in the base", async () => {
		const { git, worktrees } = await repository();
		git("branch", "hitchquill/task");
		const path = await worktrees.create("task");
		expect(branches(git)).toEqual(["hitchquill/task"]);
		await worktrees.remove(path);
	});
});
