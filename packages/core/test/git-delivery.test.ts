import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitDeliveryManager } from "../src/index.js";

describe("GitDeliveryManager", () => {
	it("reports branch, base, upstream divergence, dirty state, worktrees, and digest", async () => {
		const { root, remote } = await repositoryWithRemote();
		await writeFile(join(root, "staged.txt"), "staged\n");
		git(root, "add", "staged.txt");
		await writeFile(join(root, "tracked.txt"), "unstaged\n");
		await writeFile(join(root, "untracked.txt"), "untracked\n");

		const manager = new GitDeliveryManager(root);
		const snapshot = await manager.workspaceSnapshot("HEAD~0");
		expect(snapshot.repository).toBe(await realpath(root));
		expect(snapshot.branch).toBe("main");
		expect(snapshot.detached).toBe(false);
		expect(snapshot.base).toBe("HEAD~0");
		expect(snapshot.baseCommit).toBe(snapshot.head);
		expect(snapshot.upstream).toBe("origin/main");
		expect(snapshot.ahead).toBe(0);
		expect(snapshot.behind).toBe(0);
		expect(snapshot.dirty).toEqual({
			clean: false,
			staged: ["staged.txt"],
			unstaged: ["tracked.txt"],
			untracked: ["untracked.txt"],
			conflicted: [],
		});
		expect(snapshot.worktrees).toContainEqual(
			expect.objectContaining({
				path: await realpath(root),
				branch: "main",
				main: true,
			}),
		);
		expect(snapshot.stateDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(remote).toContain("remote.git");
	}, 20_000);

	it("requires an exact confirmation, rejects stale proposals, and opens isolated worktrees", async () => {
		const root = await repository();
		const manager = new GitDeliveryManager(root);
		const create = await manager.prepareCreateBranch({ branch: "feature" });
		await expect(
			manager.executeProposal({
				proposalId: create.id,
				confirmationId: "missing",
			}),
		).rejects.toThrow("explicit confirmation");
		expect(() =>
			manager.confirmProposal({ proposalId: create.id, digest: "wrong" }),
		).toThrow("digest");
		const createConfirmation = manager.confirmProposal({
			proposalId: create.id,
			digest: create.digest,
		});
		await manager.executeProposal({
			proposalId: create.id,
			confirmationId: createConfirmation.id,
		});
		expect(git(root, "show-ref", "--verify", "refs/heads/feature")).toContain(
			"refs/heads/feature",
		);

		const stale = await manager.prepareSwitchBranch({ branch: "feature" });
		const staleConfirmation = manager.confirmProposal({
			proposalId: stale.id,
			digest: stale.digest,
		});
		await writeFile(join(root, "new.txt"), "changed after review\n");
		await expect(
			manager.executeProposal({
				proposalId: stale.id,
				confirmationId: staleConfirmation.id,
			}),
		).rejects.toThrow("stale Git proposal");
		expect(git(root, "branch", "--show-current").trim()).toBe("main");

		git(root, "clean", "-f");
		const worktree = await manager.prepareOpenWorktree({
			taskId: "review-fix",
		});
		const worktreeConfirmation = manager.confirmProposal({
			proposalId: worktree.id,
			digest: worktree.digest,
		});
		const opened = await manager.executeProposal({
			proposalId: worktree.id,
			confirmationId: worktreeConfirmation.id,
		});
		expect(opened.worktreePath).toBe(
			await realpath(join(root, ".hitchquill", "worktrees", "review-fix")),
		);
		expect(
			git(opened.worktreePath as string, "branch", "--show-current").trim(),
		).toBe("hitchquill/review-fix");
	}, 20_000);

	it("expires server-authored proposals", async () => {
		const root = await repository();
		let now = new Date("2026-01-01T00:00:00.000Z");
		const manager = new GitDeliveryManager(root, {
			proposalTtlMs: 1_000,
			now: () => now,
		});
		const proposal = await manager.prepareCreateBranch({ branch: "expired" });
		now = new Date("2026-01-01T00:00:02.000Z");
		expect(() =>
			manager.confirmProposal({
				proposalId: proposal.id,
				digest: proposal.digest,
			}),
		).toThrow("expired");
	}, 20_000);

	it("consumes a confirmation before concurrent Git mutation execution", async () => {
		const root = await repository();
		const manager = new GitDeliveryManager(root);
		const proposal = await manager.prepareCreateBranch({ branch: "one-shot" });
		const confirmation = manager.confirmProposal({
			proposalId: proposal.id,
			digest: proposal.digest,
		});
		const results = await Promise.allSettled([
			manager.executeProposal({
				proposalId: proposal.id,
				confirmationId: confirmation.id,
			}),
			manager.executeProposal({
				proposalId: proposal.id,
				confirmationId: confirmation.id,
			}),
		]);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			results.filter((result) => result.status === "rejected"),
		).toHaveLength(1);
		expect(git(root, "show-ref", "--verify", "refs/heads/one-shot")).toContain(
			"refs/heads/one-shot",
		);
	}, 20_000);

	it("commits exactly the reviewed patch while preserving unrelated staged and unstaged changes", async () => {
		const root = await repository();
		await writeFile(join(root, "tracked.txt"), "reviewed\n");
		await writeFile(join(root, "staged.txt"), "unrelated staged\n");
		git(root, "add", "staged.txt");
		await writeFile(join(root, "unstaged.txt"), "unrelated unstaged\n");
		const patch = git(root, "diff", "--binary", "HEAD", "--", "tracked.txt");

		const manager = new GitDeliveryManager(root);
		const proposal = await manager.prepareCommit({
			message: "Apply reviewed change",
			patch,
		});
		expect(proposal.details.patchDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(proposal.details).not.toHaveProperty("patch");
		const confirmation = manager.confirmProposal({
			proposalId: proposal.id,
			digest: proposal.digest,
		});
		const result = await manager.executeProposal({
			proposalId: proposal.id,
			confirmationId: confirmation.id,
		});

		expect(result.commit).toBe(git(root, "rev-parse", "HEAD").trim());
		expect(git(root, "show", "HEAD:tracked.txt")).toBe("reviewed\n");
		expect(git(root, "show", "HEAD:staged.txt")).toBe("base staged\n");
		expect(git(root, "show", "HEAD:unstaged.txt")).toBe("base unstaged\n");
		expect(git(root, "diff", "--cached", "--", "staged.txt")).toContain(
			"unrelated staged",
		);
		expect(git(root, "diff", "--", "unstaged.txt")).toContain(
			"unrelated unstaged",
		);
		expect(git(root, "status", "--porcelain=v1")).toBe(
			"M  staged.txt\n M unstaged.txt\n",
		);
		expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe(
			"reviewed\n",
		);
	}, 20_000);

	it("pushes only after confirmation and rejects a stale head", async () => {
		const { root, remote } = await repositoryWithRemote();
		await writeFile(join(root, "tracked.txt"), "next\n");
		git(root, "add", "tracked.txt");
		git(root, "commit", "-qm", "next");
		const manager = new GitDeliveryManager(root);
		const stale = await manager.preparePush();
		const staleConfirmation = manager.confirmProposal({
			proposalId: stale.id,
			digest: stale.digest,
		});
		await writeFile(join(root, "tracked.txt"), "dirty\n");
		await expect(
			manager.executeProposal({
				proposalId: stale.id,
				confirmationId: staleConfirmation.id,
			}),
		).rejects.toThrow("stale Git proposal");
		git(root, "restore", "tracked.txt");

		const proposal = await manager.preparePush();
		const confirmation = manager.confirmProposal({
			proposalId: proposal.id,
			digest: proposal.digest,
		});
		const result = await manager.executeProposal({
			proposalId: proposal.id,
			confirmationId: confirmation.id,
		});
		expect(result).toEqual(
			expect.objectContaining({
				remote: "origin",
				branch: "main",
				refspec: "HEAD:refs/heads/main",
			}),
		);
		expect(git(remote, "rev-parse", "refs/heads/main").trim()).toBe(
			git(root, "rev-parse", "HEAD").trim(),
		);
	}, 20_000);
});

async function repository(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-git-delivery-"));
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	await writeFile(join(root, "tracked.txt"), "base\n");
	await writeFile(join(root, "staged.txt"), "base staged\n");
	await writeFile(join(root, "unstaged.txt"), "base unstaged\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "initial");
	return root;
}

async function repositoryWithRemote(): Promise<{
	root: string;
	remote: string;
}> {
	const root = await repository();
	const remote = await mkdtemp(
		join(tmpdir(), "hitchquill-git-delivery-remote.git-"),
	);
	git(remote, "init", "--bare", "-q");
	git(root, "remote", "add", "origin", remote);
	git(root, "push", "-q", "-u", "origin", "main");
	return { root, remote };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}
