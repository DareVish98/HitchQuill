import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	sanitizeWorktreeSlug,
	WorktreeManager,
	worktreeSlugFromPrompt,
} from "../src/index.js";

function git(path: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
}

async function repository(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-per-chat-worktree-"));
	git(root, "init", "-q");
	git(root, "config", "user.name", "Test");
	git(root, "config", "user.email", "test@example.com");
	await writeFile(join(root, "README.md"), "initial\n");
	git(root, "add", "README.md");
	git(root, "commit", "-qm", "initial");
	return root;
}

describe("per-chat worktree primitives", () => {
	it("sanitizes and prioritizes ticket/MR references in short prompt names", async () => {
		expect(sanitizeWorktreeSlug(" New Feature / Secret! ")).toBe(
			"new-feature-secret",
		);
		expect(sanitizeWorktreeSlug("x".repeat(80))).toHaveLength(48);
		expect(
			worktreeSlugFromPrompt("investigate the button usage in hitchquill"),
		).toBe("investigate-button-hitchquill");
		expect(worktreeSlugFromPrompt("Implement PROJ-1234 settings")).toBe(
			"proj-1234-implement-settings",
		);
		expect(worktreeSlugFromPrompt("PROJ-1901: User trails import")).toBe(
			"proj-1901-user-trails-import",
		);
		expect(
			worktreeSlugFromPrompt("PROJ-1901: User trails import\nReply only OK."),
		).toBe("proj-1901-user-trails-import");
		expect(worktreeSlugFromPrompt("PROJ-1901")).toBe("proj-1901");
		expect(worktreeSlugFromPrompt("Review MR !42 please")).toBe("mr-42");
		const manager = new WorktreeManager(await repository(), "chat/");
		const first = await manager.suggestName(
			"Investigate the button usage in hitchquill",
		);
		expect(first).toEqual({
			slug: "investigate-button-hitchquill",
			branch: "chat/investigate-button-hitchquill",
		});
		await manager.create(first.slug, "HEAD", first.branch);
		expect(
			await manager.suggestName("same prompt", "Investigate button hitchquill"),
		).toEqual({
			slug: "investigate-button-hitchquill-2",
			branch: "chat/investigate-button-hitchquill-2",
		});
	});

	it("checks registration without scanning unrelated missing checkouts", async () => {
		const root = await repository();
		const manager = new WorktreeManager(root);
		const path = await manager.create("unrelated");
		await rename(path, `${path}-moved`);
		const entries = await manager.registered();
		expect(entries.find((entry) => entry.path === path)).toMatchObject({
			branch: "hitchquill/unrelated",
			bare: false,
		});
		const canonicalRoot = await realpath(root);
		expect(entries.find((entry) => entry.path === canonicalRoot)).toBeDefined();
	});

	it("creates on a specified base ref and reports dirty/ahead/behind/in-use", async () => {
		const root = await repository();
		const base = git(root, "rev-parse", "HEAD");
		git(root, "branch", "stable", base);
		await writeFile(join(root, "README.md"), "later\n");
		git(root, "commit", "-qam", "main advances");
		const manager = new WorktreeManager(root);
		const path = await manager.create("from-stable", "stable");
		expect(git(path, "rev-parse", "HEAD")).toBe(base);
		expect(
			(await manager.list({ inUsePaths: [path] })).find(
				(entry) => entry.path === path,
			),
		).toMatchObject({
			branch: "hitchquill/from-stable",
			dirty: false,
			inUse: true,
			ahead: 0,
			behind: 1,
		});
		await writeFile(join(path, "untracked.txt"), "not committed");
		expect(
			(await manager.list()).find((entry) => entry.path === path),
		).toMatchObject({ dirty: true, inUse: false });
		await expect(manager.remove(path)).rejects.toThrow("uncommitted changes");
		expect(git(path, "rev-parse", "HEAD")).toBe(base);
		await manager.remove(path, { force: true });
		expect(
			(await manager.list()).find((entry) => entry.path === path),
		).toBeUndefined();
	});

	it("renames an unused branch and directory while preserving uncommitted changes", async () => {
		const root = await repository();
		const manager = new WorktreeManager(root);
		const baseCommit = git(root, "rev-parse", "HEAD");
		const path = await manager.create("temporary");
		await writeFile(join(path, "draft.txt"), "keep this");
		await expect(
			manager.rename(path, "final", { baseCommit, canRename: false }),
		).rejects.toThrow("in use");
		const destination = await manager.rename(path, "Final Name", {
			baseCommit,
			canRename: async () => true,
		});
		expect(destination).toBe(
			await realpath(join(root, ".hitchquill", "worktrees", "final-name")),
		);
		expect(git(destination, "branch", "--show-current")).toBe(
			"hitchquill/final-name",
		);
		expect(
			(await manager.list()).find((entry) => entry.path === destination)?.dirty,
		).toBe(true);
		await expect(
			manager.rename(destination, "final-name", {
				baseCommit,
				canRename: true,
			}),
		).resolves.toBe(destination);
		const other = await manager.create("collision");
		await expect(
			manager.rename(destination, "collision", { baseCommit, canRename: true }),
		).rejects.toThrow("already exists");
		await manager.remove(other);
		await manager.remove(destination, { force: true });
	});

	it("refuses rename after commits beyond the base", async () => {
		const root = await repository();
		const manager = new WorktreeManager(root);
		const baseCommit = git(root, "rev-parse", "HEAD");
		const path = await manager.create("committed");
		await writeFile(join(path, "new.txt"), "committed");
		git(path, "add", "new.txt");
		git(path, "commit", "-qm", "advance worktree");
		await expect(
			manager.rename(path, "different", { baseCommit, canRename: true }),
		).rejects.toThrow("commits beyond the base");
		expect(
			(await manager.list({ baseRef: baseCommit })).find(
				(entry) => entry.path === path,
			)?.ahead,
		).toBe(1);
		await manager.remove(path);
	});
});
