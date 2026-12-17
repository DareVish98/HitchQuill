import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitDeliveryManager } from "../src/index.js";

describe("GitDeliveryManager rebase-push", () => {
	it("rebases onto the remote default branch and force-pushes with a lease", async () => {
		const { root, remote } = await scenario();
		const before = git(root, "rev-parse", "HEAD").trim();
		const manager = new GitDeliveryManager(root);
		const proposal = await manager.prepareRebasePush();
		expect(proposal.kind).toBe("rebase-push");
		expect(proposal.details).toEqual(
			expect.objectContaining({
				branch: "feat",
				remote: "origin",
				onto: "origin/main",
				commits: 1,
				expectedRemote: before,
			}),
		);
		const result = await confirmAndRun(manager, proposal);

		const after = git(root, "rev-parse", "HEAD").trim();
		expect(after).not.toBe(before);
		expect(result).toEqual(
			expect.objectContaining({
				changed: true,
				branch: "feat",
				commit: after,
				previousCommit: before,
			}),
		);
		// the remote branch is the rebased one, on top of the new main
		expect(git(remote, "rev-parse", "refs/heads/feat").trim()).toBe(after);
		expect(git(root, "rev-parse", "HEAD~1").trim()).toBe(
			git(remote, "rev-parse", "refs/heads/main").trim(),
		);
		// and the old head is still reachable
		expect(git(root, "rev-parse", result.backupRef ?? "").trim()).toBe(before);
	}, 30_000);

	it("leaves the remote alone when someone pushed in the meantime", async () => {
		const { root, remote } = await scenario();
		const before = git(root, "rev-parse", "HEAD").trim();
		const manager = new GitDeliveryManager(root);
		const proposal = await manager.prepareRebasePush();
		const confirmation = manager.confirmProposal({
			proposalId: proposal.id,
			digest: proposal.digest,
		});
		// a teammate pushes to the same branch after the proposal was made
		const other = await mkdtemp(join(tmpdir(), "hitchquill-rebase-other-"));
		git(other, "clone", "-q", "-b", "feat", remote, ".");
		git(other, "config", "user.email", "o@example.com");
		git(other, "config", "user.name", "Other");
		await writeFile(join(other, "theirs.txt"), "theirs\n");
		git(other, "add", ".");
		git(other, "commit", "-qm", "theirs");
		git(other, "push", "-q", "origin", "feat");
		const theirs = git(other, "rev-parse", "HEAD").trim();

		await expect(
			manager.executeProposal({
				proposalId: proposal.id,
				confirmationId: confirmation.id,
			}),
		).rejects.toThrow(/push was refused/);
		expect(git(remote, "rev-parse", "refs/heads/feat").trim()).toBe(theirs);
		expect(
			git(
				root,
				"rev-parse",
				"refs/hitchquill/rebase-backup/" + proposal.id,
			).trim(),
		).toBe(before);
	}, 30_000);

	it("aborts a conflicting rebase and leaves the branch untouched", async () => {
		const { root, remote } = await scenario({ conflict: true });
		const before = git(root, "rev-parse", "HEAD").trim();
		const manager = new GitDeliveryManager(root);
		const proposal = await manager.prepareRebasePush();
		await expect(confirmAndRun(manager, proposal)).rejects.toThrow(
			/rebase onto origin\/main failed and was aborted/,
		);
		expect(git(root, "rev-parse", "HEAD").trim()).toBe(before);
		expect(git(root, "status", "--porcelain")).toBe("");
		expect(git(remote, "rev-parse", "refs/heads/feat").trim()).toBe(before);
	}, 30_000);

	it("refuses shared branches, a dirty tree, nothing to rebase and unpushed branches", async () => {
		const { root } = await scenario();
		const manager = new GitDeliveryManager(root);

		await writeFile(join(root, "dirty.txt"), "x\n");
		await expect(manager.prepareRebasePush()).rejects.toThrow(
			/clean workspace/,
		);
		await rm(join(root, "dirty.txt"));

		await expect(manager.prepareRebasePush({ onto: "feat" })).rejects.toThrow(
			/nothing to rebase/,
		);
		await expect(
			manager.prepareRebasePush({ branch: "other" }),
		).rejects.toThrow(/only the checked-out branch/);

		git(root, "switch", "-q", "-c", "local-only");
		await expect(manager.prepareRebasePush()).rejects.toThrow(
			/has not been pushed/,
		);

		git(root, "switch", "-q", "main");
		await expect(manager.prepareRebasePush()).rejects.toThrow(/shared branch/);
	}, 30_000);

	it("refuses a branch with merge commits", async () => {
		const { root } = await scenario();
		git(root, "switch", "-q", "-c", "side", "origin/main~1");
		await writeFile(join(root, "side.txt"), "s\n");
		git(root, "add", ".");
		git(root, "commit", "-qm", "side");
		git(root, "switch", "-q", "feat");
		git(root, "merge", "-q", "--no-ff", "-m", "merge side", "side");
		git(root, "push", "-q", "origin", "feat");
		const manager = new GitDeliveryManager(root);
		await expect(manager.prepareRebasePush()).rejects.toThrow(/merge commits/);
	}, 30_000);
});

async function confirmAndRun(
	manager: GitDeliveryManager,
	proposal: Awaited<ReturnType<GitDeliveryManager["prepareRebasePush"]>>,
) {
	const confirmation = manager.confirmProposal({
		proposalId: proposal.id,
		digest: proposal.digest,
	});
	return manager.executeProposal({
		proposalId: proposal.id,
		confirmationId: confirmation.id,
	});
}

/** main on a remote, a pushed `feat` branch with one commit, and a newer
 * commit on the remote's main that `feat` does not have yet. */
async function scenario(
	options: { conflict?: boolean } = {},
): Promise<{ root: string; remote: string }> {
	const root = await mkdtemp(join(tmpdir(), "hitchquill-rebase-"));
	const remote = await mkdtemp(join(tmpdir(), "hitchquill-rebase-remote.git-"));
	git(remote, "init", "--bare", "-q", "-b", "main");
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.email", "test@example.com");
	git(root, "config", "user.name", "Test");
	await writeFile(join(root, "tracked.txt"), "base\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "initial");
	git(root, "remote", "add", "origin", remote);
	git(root, "push", "-q", "-u", "origin", "main");

	git(root, "switch", "-q", "-c", "feat");
	await writeFile(
		join(root, options.conflict ? "tracked.txt" : "feature.txt"),
		"feature\n",
	);
	git(root, "add", ".");
	git(root, "commit", "-qm", "feature");
	git(root, "push", "-q", "-u", "origin", "feat");

	git(root, "switch", "-q", "main");
	await writeFile(
		join(root, options.conflict ? "tracked.txt" : "main-news.txt"),
		"news\n",
	);
	git(root, "add", ".");
	git(root, "commit", "-qm", "news on main");
	git(root, "push", "-q", "origin", "main");
	git(root, "reset", "-q", "--hard", "HEAD~1");
	git(root, "fetch", "-q", "origin");
	git(root, "remote", "set-head", "origin", "main");
	git(root, "switch", "-q", "feat");
	return { root, remote };
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}
