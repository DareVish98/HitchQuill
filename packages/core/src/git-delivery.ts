import { spawn } from "node:child_process";
import { COPYFILE_EXCL } from "node:constants";
import { createHash, randomUUID } from "node:crypto";
import {
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { isProtectedBranchName } from "./command-policy.js";

export type GitDirtyState = {
	clean: boolean;
	staged: string[];
	unstaged: string[];
	untracked: string[];
	conflicted: string[];
};

export type GitWorktreeState = {
	path: string;
	head?: string;
	branch?: string;
	bare: boolean;
	detached: boolean;
	locked?: string;
	prunable?: string;
	main: boolean;
	managed: boolean;
	child: boolean;
};

export type GitWorkspaceSnapshot = {
	repository: string;
	head: string;
	branch?: string;
	detached: boolean;
	base: string;
	baseCommit: string;
	upstream?: string;
	ahead: number;
	behind: number;
	dirty: GitDirtyState;
	worktrees: GitWorktreeState[];
	stateDigest: string;
};

export type GitMutationKind =
	| "create-branch"
	| "switch-branch"
	| "open-worktree"
	| "commit"
	| "push"
	| "rebase-push";

export type GitMutationProposal = {
	id: string;
	kind: GitMutationKind;
	summary: string;
	repository: string;
	targetHead: string;
	targetStateDigest: string;
	details: Record<string, unknown>;
	createdAt: string;
	expiresAt: string;
	digest: string;
};

export type GitMutationConfirmation = {
	id: string;
	proposalId: string;
	proposalDigest: string;
	confirmedAt: string;
};

export type GitMutationResult = {
	proposalId: string;
	kind: GitMutationKind;
	changed: boolean;
	branch?: string;
	worktreePath?: string;
	commit?: string;
	remote?: string;
	refspec?: string;
	/** rebase-push: where the branch was before it was rebased. */
	previousCommit?: string;
	/** rebase-push: a ref that keeps `previousCommit` reachable. */
	backupRef?: string;
};

type StoredProposal = GitMutationProposal & {
	payload:
		| { kind: "create-branch"; branch: string; startPoint: string }
		| { kind: "switch-branch"; branch: string }
		| {
				kind: "open-worktree";
				taskId: string;
				base: string;
				path: string;
				branch: string;
		  }
		| { kind: "commit"; message: string; patch: string }
		| { kind: "push"; remote: string; branch: string; refspec: string }
		| {
				kind: "rebase-push";
				remote: string;
				branch: string;
				onto: string;
				ontoCommit: string;
				/** The commit the remote branch must still be at for the force-push. */
				expectedRemote: string;
				commits: number;
		  };
};

const DEFAULT_PROPOSAL_TTL_MS = 10 * 60_000;

/**
 * Git mutations are a two-step operation: the manager authors an expiring,
 * state-bound proposal, then a caller explicitly confirms that exact digest.
 * Execution only accepts server-held proposals and revalidates the complete
 * tracked, staged, and untracked workspace state before changing anything.
 */
export class GitDeliveryManager {
	private readonly proposals = new Map<string, StoredProposal>();
	private readonly confirmations = new Map<string, GitMutationConfirmation>();
	private readonly proposalTtlMs: number;
	private readonly now: () => Date;

	constructor(
		private readonly repository: string,
		options: { proposalTtlMs?: number; now?: () => Date } = {},
	) {
		this.proposalTtlMs = Math.max(
			1,
			options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS,
		);
		this.now = options.now ?? (() => new Date());
	}

	/** Read-only unified diff of the working tree against HEAD, including
	 * untracked files, optionally limited to `paths`. Bounded by maxBytes. */
	async workingTreePatch(
		paths?: string[],
		maxBytes = 200_000,
	): Promise<{ patch: string; files: string[]; truncated: boolean }> {
		const repository = await realpath(this.repository);
		const scope = paths?.length ? ["--", ...paths] : [];
		if (paths && paths.length === 0)
			return { patch: "", files: [], truncated: false };
		const tracked = await gitResult(repository, [
			"diff",
			"HEAD",
			"--no-color",
			"--no-ext-diff",
			...scope,
		]);
		let patch = tracked.code === 0 ? tracked.stdout : "";
		const untracked = (
			await gitResult(repository, [
				"ls-files",
				"--others",
				"--exclude-standard",
				"-z",
				...scope,
			])
		).stdout
			.split("\0")
			.filter(Boolean);
		for (const file of untracked) {
			if (Buffer.byteLength(patch) > maxBytes) break;
			const added = await gitResult(repository, [
				"diff",
				"--no-index",
				"--no-color",
				"--no-ext-diff",
				"--",
				"/dev/null",
				file,
			]);
			patch += added.stdout;
		}
		const truncated = Buffer.byteLength(patch) > maxBytes;
		if (truncated) patch = Buffer.from(patch).subarray(0, maxBytes).toString();
		const files = [...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map(
			(match) => match[2] ?? match[1] ?? "",
		);
		return { patch, files: [...new Set(files)].filter(Boolean), truncated };
	}

	async workspaceSnapshot(base?: string): Promise<GitWorkspaceSnapshot> {
		const repository = await realpath(this.repository);
		const head = (await git(repository, ["rev-parse", "HEAD"])).trim();
		const branch =
			(
				await gitResult(repository, [
					"symbolic-ref",
					"--quiet",
					"--short",
					"HEAD",
				])
			).stdout.trim() || undefined;
		const upstream =
			(
				await gitResult(repository, [
					"rev-parse",
					"--abbrev-ref",
					"--symbolic-full-name",
					"@{upstream}",
				])
			).stdout.trim() || undefined;
		const baseRef = base ?? upstream ?? "HEAD";
		assertRevision(baseRef, "base revision");
		const baseCommit = (
			await git(repository, ["rev-parse", "--verify", baseRef])
		).trim();
		let ahead = 0;
		let behind = 0;
		if (upstream) {
			const counts = (
				await git(repository, [
					"rev-list",
					"--left-right",
					"--count",
					`${upstream}...HEAD`,
				])
			)
				.trim()
				.split(/\s+/)
				.map(Number);
			behind = counts[0] ?? 0;
			ahead = counts[1] ?? 0;
		}
		return {
			repository,
			head,
			branch,
			detached: !branch,
			base: baseRef,
			baseCommit,
			upstream,
			ahead,
			behind,
			dirty: await dirtyState(repository),
			worktrees: await listWorktrees(repository),
			stateDigest: await repositoryStateDigest(repository),
		};
	}

	async prepareCreateBranch(input: {
		branch: string;
		startPoint?: string;
	}): Promise<GitMutationProposal> {
		assertBranchName(input.branch);
		const snapshot = await this.workspaceSnapshot();
		const startPoint = input.startPoint ?? snapshot.head;
		assertRevision(startPoint, "start point");
		await git(snapshot.repository, [
			"check-ref-format",
			"--branch",
			input.branch,
		]);
		await git(snapshot.repository, ["rev-parse", "--verify", startPoint]);
		const exists = await gitResult(snapshot.repository, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/heads/${input.branch}`,
		]);
		if (exists.code === 0)
			throw new Error(`branch already exists: ${input.branch}`);
		return this.storeProposal(
			snapshot,
			{
				kind: "create-branch",
				branch: input.branch,
				startPoint,
			},
			`Create branch ${input.branch} at ${startPoint}`,
		);
	}

	async prepareSwitchBranch(input: {
		branch: string;
	}): Promise<GitMutationProposal> {
		assertBranchName(input.branch);
		const snapshot = await this.workspaceSnapshot();
		if (!snapshot.dirty.clean)
			throw new Error(
				"switching branches requires a clean workspace and index",
			);
		await git(snapshot.repository, [
			"check-ref-format",
			"--branch",
			input.branch,
		]);
		await git(snapshot.repository, [
			"show-ref",
			"--verify",
			`refs/heads/${input.branch}`,
		]);
		return this.storeProposal(
			snapshot,
			{ kind: "switch-branch", branch: input.branch },
			`Switch to branch ${input.branch}`,
		);
	}

	async prepareOpenWorktree(input: {
		taskId: string;
		base?: string;
	}): Promise<GitMutationProposal> {
		assertTaskId(input.taskId);
		const snapshot = await this.workspaceSnapshot();
		const base = input.base ?? snapshot.head;
		assertRevision(base, "base revision");
		await git(snapshot.repository, ["rev-parse", "--verify", base]);
		const path = resolve(
			snapshot.repository,
			".hitchquill",
			"worktrees",
			input.taskId,
		);
		const branch = `hitchquill/${input.taskId}`;
		await git(snapshot.repository, ["check-ref-format", "--branch", branch]);
		const existingBranch = await gitResult(snapshot.repository, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/heads/${branch}`,
		]);
		if (existingBranch.code === 0)
			throw new Error(`branch already exists: ${branch}`);
		return this.storeProposal(
			snapshot,
			{ kind: "open-worktree", taskId: input.taskId, base, path, branch },
			`Open isolated worktree ${input.taskId} from ${base}`,
		);
	}

	async prepareCommit(input: {
		message: string;
		patch: string;
	}): Promise<GitMutationProposal> {
		const message = input.message.trim();
		if (!message) throw new Error("commit message is required");
		if (!input.patch.trim()) throw new Error("reviewed patch is required");
		const snapshot = await this.workspaceSnapshot();
		await verifyPatch(snapshot.repository, input.patch);
		return this.storeProposal(
			snapshot,
			{ kind: "commit", message, patch: input.patch },
			`Commit reviewed patch as: ${message.split("\n", 1)[0]}`,
			{
				message,
				patchDigest: digest(input.patch),
				patchBytes: Buffer.byteLength(input.patch),
			},
		);
	}

	async preparePush(
		input: { remote?: string; branch?: string } = {},
	): Promise<GitMutationProposal> {
		const snapshot = await this.workspaceSnapshot();
		const branch = input.branch ?? snapshot.branch;
		if (!branch) throw new Error("pushing requires a named local branch");
		assertBranchName(branch);
		await git(snapshot.repository, ["check-ref-format", "--branch", branch]);
		const remote =
			input.remote ?? upstreamRemote(snapshot.upstream) ?? "origin";
		assertRemoteName(remote);
		await git(snapshot.repository, ["remote", "get-url", remote]);
		const refspec = `HEAD:refs/heads/${branch}`;
		return this.storeProposal(
			snapshot,
			{ kind: "push", remote, branch, refspec },
			`Push ${snapshot.head} to ${remote}/${branch}`,
		);
	}

	/**
	 * Rebases the checked-out branch onto `onto` and publishes it with a
	 * force-push that is leased to the remote commit seen at prepare time. This
	 * is the trusted path for the one force-push a rebase needs: it is bound to
	 * a confirmed, state-checked proposal, never rewrites a shared branch, and
	 * is refused by the remote if anyone pushed in the meantime.
	 */
	async prepareRebasePush(
		input: { remote?: string; branch?: string; onto?: string } = {},
	): Promise<GitMutationProposal> {
		const snapshot = await this.workspaceSnapshot();
		const branch = snapshot.branch;
		if (!branch) throw new Error("rebasing requires a named local branch");
		if (input.branch !== undefined && input.branch !== branch)
			throw new Error(
				`only the checked-out branch can be rebased (on ${branch}, asked for ${input.branch})`,
			);
		assertBranchName(branch);
		await git(snapshot.repository, ["check-ref-format", "--branch", branch]);
		if (isProtectedBranchName(branch, []))
			throw new Error(`refusing to rewrite shared branch ${branch}`);
		if (!snapshot.dirty.clean)
			throw new Error("rebasing requires a clean workspace and index");
		const remote =
			input.remote ?? upstreamRemote(snapshot.upstream) ?? "origin";
		assertRemoteName(remote);
		await git(snapshot.repository, ["remote", "get-url", remote]);
		const onto =
			input.onto ?? (await remoteDefaultBranch(snapshot.repository, remote));
		if (!onto)
			throw new Error(
				`cannot tell which branch to rebase onto: ${remote} has no default branch recorded; pass \`onto\``,
			);
		assertRevision(onto, "rebase target");
		const ontoCommit = (
			await git(snapshot.repository, [
				"rev-parse",
				"--verify",
				`${onto}^{commit}`,
			])
		).trim();
		const remoteBranch = await gitResult(snapshot.repository, [
			"rev-parse",
			"--verify",
			"--quiet",
			`refs/remotes/${remote}/${branch}^{commit}`,
		]);
		const expectedRemote = remoteBranch.stdout.trim();
		if (remoteBranch.code !== 0 || !expectedRemote)
			throw new Error(
				`${branch} has not been pushed to ${remote} (or ${remote} was not fetched): use a normal push instead`,
			);
		const alreadyBased = await gitResult(snapshot.repository, [
			"merge-base",
			"--is-ancestor",
			ontoCommit,
			snapshot.head,
		]);
		if (alreadyBased.code === 0)
			throw new Error(`${branch} already contains ${onto}: nothing to rebase`);
		const merges = (
			await git(snapshot.repository, [
				"rev-list",
				"--merges",
				"--count",
				`${ontoCommit}..${snapshot.head}`,
			])
		).trim();
		if (merges !== "0")
			throw new Error(
				`${branch} contains merge commits, which a rebase would flatten`,
			);
		const commits = Number(
			(
				await git(snapshot.repository, [
					"rev-list",
					"--count",
					`${ontoCommit}..${snapshot.head}`,
				])
			).trim(),
		);
		return this.storeProposal(
			snapshot,
			{
				kind: "rebase-push",
				remote,
				branch,
				onto,
				ontoCommit,
				expectedRemote,
				commits,
			},
			`Rebase ${branch} (${commits} commit${commits === 1 ? "" : "s"}) onto ${onto} and force-push to ${remote}/${branch}, only if it is still at ${expectedRemote.slice(0, 10)}`,
		);
	}

	confirmProposal(input: {
		proposalId: string;
		digest: string;
	}): GitMutationConfirmation {
		const proposal = this.requireLiveProposal(input.proposalId);
		if (proposal.digest !== input.digest)
			throw new Error(
				"proposal digest does not match the server-authored proposal",
			);
		const confirmation: GitMutationConfirmation = {
			id: randomUUID(),
			proposalId: proposal.id,
			proposalDigest: proposal.digest,
			confirmedAt: this.now().toISOString(),
		};
		this.confirmations.set(confirmation.id, confirmation);
		return structuredClone(confirmation);
	}

	async executeProposal(input: {
		proposalId: string;
		confirmationId: string;
	}): Promise<GitMutationResult> {
		const proposal = this.requireLiveProposal(input.proposalId);
		const confirmation = this.confirmations.get(input.confirmationId);
		if (
			!confirmation ||
			confirmation.proposalId !== proposal.id ||
			confirmation.proposalDigest !== proposal.digest
		)
			throw new Error("explicit confirmation is required for this proposal");
		// Consume both capabilities before the first await. A second concurrent
		// caller can no longer reuse one confirmation for another remote effect.
		// Failures require a freshly prepared and confirmed proposal.
		this.confirmations.delete(confirmation.id);
		this.proposals.delete(proposal.id);
		await this.assertUnchanged(proposal);
		let result: GitMutationResult;
		switch (proposal.payload.kind) {
			case "create-branch":
				await git(proposal.repository, [
					"branch",
					"--",
					proposal.payload.branch,
					proposal.payload.startPoint,
				]);
				result = {
					proposalId: proposal.id,
					kind: proposal.kind,
					changed: true,
					branch: proposal.payload.branch,
				};
				break;
			case "switch-branch":
				await git(proposal.repository, ["switch", proposal.payload.branch]);
				result = {
					proposalId: proposal.id,
					kind: proposal.kind,
					changed: true,
					branch: proposal.payload.branch,
				};
				break;
			case "open-worktree":
				await mkdir(dirname(proposal.payload.path), { recursive: true });
				await git(proposal.repository, [
					"worktree",
					"add",
					"-b",
					proposal.payload.branch,
					proposal.payload.path,
					proposal.payload.base,
				]);
				result = {
					proposalId: proposal.id,
					kind: proposal.kind,
					changed: true,
					branch: proposal.payload.branch,
					worktreePath: await realpath(proposal.payload.path),
				};
				break;
			case "commit": {
				const commit = await commitReviewedPatch(
					proposal.repository,
					proposal.targetHead,
					proposal.payload.message,
					proposal.payload.patch,
					proposal.targetStateDigest,
				);
				result = {
					proposalId: proposal.id,
					kind: proposal.kind,
					changed: true,
					commit,
				};
				break;
			}
			case "push":
				await git(proposal.repository, [
					"push",
					proposal.payload.remote,
					proposal.payload.refspec,
				]);
				result = {
					proposalId: proposal.id,
					kind: proposal.kind,
					changed: true,
					branch: proposal.payload.branch,
					remote: proposal.payload.remote,
					refspec: proposal.payload.refspec,
				};
				break;
			case "rebase-push": {
				const { remote, branch, ontoCommit, expectedRemote } = proposal.payload;
				const current = (
					await gitResult(proposal.repository, [
						"symbolic-ref",
						"--quiet",
						"--short",
						"HEAD",
					])
				).stdout.trim();
				if (current !== branch)
					throw new Error("stale Git proposal: checked-out branch changed");
				const backupRef = `refs/hitchquill/rebase-backup/${proposal.id}`;
				await git(proposal.repository, [
					"update-ref",
					backupRef,
					proposal.targetHead,
				]);
				const rebase = await gitResult(
					proposal.repository,
					["rebase", ontoCommit],
					undefined,
					{ GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" },
				);
				if (rebase.code !== 0) {
					await gitResult(proposal.repository, ["rebase", "--abort"]);
					throw new Error(
						`rebase onto ${proposal.payload.onto} failed and was aborted; ${branch} is unchanged: ${rebase.stderr.trim() || rebase.stdout.trim()}`,
					);
				}
				const commit = (
					await git(proposal.repository, ["rev-parse", "HEAD"])
				).trim();
				const refspec = `HEAD:refs/heads/${branch}`;
				if (commit === proposal.targetHead) {
					result = {
						proposalId: proposal.id,
						kind: proposal.kind,
						changed: false,
						branch,
						commit,
					};
					break;
				}
				const push = await gitResult(proposal.repository, [
					"push",
					`--force-with-lease=refs/heads/${branch}:${expectedRemote}`,
					remote,
					refspec,
				]);
				if (push.code !== 0)
					throw new Error(
						`${branch} was rebased locally but the push was refused, so ${remote} is unchanged (someone may have pushed to it; fetch and prepare again). Previous head ${proposal.targetHead} is kept at ${backupRef}: ${push.stderr.trim()}`,
					);
				result = {
					proposalId: proposal.id,
					kind: proposal.kind,
					changed: true,
					branch,
					commit,
					remote,
					refspec,
					previousCommit: proposal.targetHead,
					backupRef,
				};
				break;
			}
		}
		return result;
	}

	private storeProposal(
		snapshot: GitWorkspaceSnapshot,
		payload: StoredProposal["payload"],
		summary: string,
		details: Record<string, unknown> = {},
	): GitMutationProposal {
		const createdAt = this.now();
		const proposalWithoutDigest = {
			id: randomUUID(),
			kind: payload.kind,
			summary,
			repository: snapshot.repository,
			targetHead: snapshot.head,
			targetStateDigest: snapshot.stateDigest,
			details: {
				...details,
				...publicPayload(payload),
			},
			createdAt: createdAt.toISOString(),
			expiresAt: new Date(
				createdAt.getTime() + this.proposalTtlMs,
			).toISOString(),
		};
		const proposal: StoredProposal = {
			...proposalWithoutDigest,
			digest: digest(proposalWithoutDigest),
			payload,
		};
		this.proposals.set(proposal.id, proposal);
		return publicProposal(proposal);
	}

	private requireLiveProposal(id: string): StoredProposal {
		const proposal = this.proposals.get(id);
		if (!proposal) throw new Error("unknown or already executed Git proposal");
		if (Date.parse(proposal.expiresAt) <= this.now().getTime()) {
			this.proposals.delete(id);
			throw new Error("Git proposal has expired; prepare a fresh proposal");
		}
		return proposal;
	}

	private async assertUnchanged(proposal: StoredProposal): Promise<void> {
		const head = (await git(proposal.repository, ["rev-parse", "HEAD"])).trim();
		if (head !== proposal.targetHead)
			throw new Error("stale Git proposal: target HEAD changed");
		if (
			(await repositoryStateDigest(proposal.repository)) !==
			proposal.targetStateDigest
		)
			throw new Error("stale Git proposal: workspace or index changed");
	}
}

function publicProposal(proposal: StoredProposal): GitMutationProposal {
	const { payload: _payload, ...value } = proposal;
	return structuredClone(value);
}

function publicPayload(
	payload: StoredProposal["payload"],
): Record<string, unknown> {
	switch (payload.kind) {
		case "commit":
			return {};
		case "create-branch":
			return { branch: payload.branch, startPoint: payload.startPoint };
		case "switch-branch":
			return { branch: payload.branch };
		case "open-worktree":
			return {
				taskId: payload.taskId,
				base: payload.base,
				path: payload.path,
				branch: payload.branch,
			};
		case "push":
			return {
				remote: payload.remote,
				branch: payload.branch,
				refspec: payload.refspec,
			};
		case "rebase-push":
			return {
				remote: payload.remote,
				branch: payload.branch,
				onto: payload.onto,
				ontoCommit: payload.ontoCommit,
				expectedRemote: payload.expectedRemote,
				commits: payload.commits,
			};
	}
}

async function commitReviewedPatch(
	repository: string,
	expectedHead: string,
	message: string,
	patch: string,
	expectedStateDigest: string,
): Promise<string> {
	const temporary = await mkdtemp(
		resolve(tmpdir(), "hitchquill-git-delivery-"),
	);
	const commitIndex = resolve(temporary, "commit-index");
	const postCommitIndex = resolve(temporary, "post-commit-index");
	const realIndex = resolve(
		repository,
		(await git(repository, ["rev-parse", "--git-path", "index"])).trim(),
	);
	const indexLock = `${realIndex}.lock`;
	const backupIndex = resolve(temporary, "original-index");
	try {
		const commitEnv = { GIT_INDEX_FILE: commitIndex };
		await git(repository, ["read-tree", expectedHead], undefined, commitEnv);
		await git(
			repository,
			["apply", "--cached", "--whitespace=nowarn", "-"],
			patch,
			commitEnv,
		);
		const tree = (
			await git(repository, ["write-tree"], undefined, commitEnv)
		).trim();
		const commit = (
			await git(
				repository,
				["commit-tree", tree, "-p", expectedHead, "-F", "-"],
				`${message}\n`,
			)
		).trim();
		const reviewedPaths = new Set(
			parseNul(
				await git(repository, [
					"diff-tree",
					"--no-commit-id",
					"--name-only",
					"-r",
					"-z",
					commit,
				]),
			),
		);
		const stagedPaths = parseNul(
			await git(repository, [
				"diff",
				"--cached",
				"--name-only",
				"-z",
				expectedHead,
				"--",
			]),
		).filter((path) => !reviewedPaths.has(path));
		let unrelatedStagedPatch = "";
		if (stagedPaths.length) {
			unrelatedStagedPatch = await git(repository, [
				"diff",
				"--cached",
				"--binary",
				expectedHead,
				"--",
				...stagedPaths.map((path) => `:(literal)${path}`),
			]);
		}
		const postEnv = { GIT_INDEX_FILE: postCommitIndex };
		await git(repository, ["read-tree", commit], undefined, postEnv);
		if (unrelatedStagedPatch)
			await git(
				repository,
				["apply", "--cached", "--whitespace=nowarn", "-"],
				unrelatedStagedPatch,
				postEnv,
			);
		try {
			await copyFile(postCommitIndex, indexLock, COPYFILE_EXCL);
		} catch (error) {
			throw new Error("Git index is locked by another operation", {
				cause: error,
			});
		}
		try {
			if ((await repositoryStateDigest(repository)) !== expectedStateDigest)
				throw new Error(
					"stale Git proposal: workspace or index changed while preparing commit",
				);
			await copyFile(realIndex, backupIndex);
			await git(repository, ["update-ref", "HEAD", commit, expectedHead]);
			try {
				await rename(indexLock, realIndex);
			} catch (error) {
				await gitResult(repository, [
					"update-ref",
					"HEAD",
					expectedHead,
					commit,
				]);
				await copyFile(backupIndex, realIndex);
				throw error;
			}
		} finally {
			await rm(indexLock, { force: true });
		}
		return commit;
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

async function verifyPatch(repository: string, patch: string): Promise<void> {
	const temporary = await mkdtemp(resolve(tmpdir(), "hitchquill-git-verify-"));
	try {
		const environment = { GIT_INDEX_FILE: resolve(temporary, "index") };
		await git(repository, ["read-tree", "HEAD"], undefined, environment);
		await git(
			repository,
			["apply", "--cached", "--check", "--whitespace=nowarn", "-"],
			patch,
			environment,
		);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

async function dirtyState(repository: string): Promise<GitDirtyState> {
	const entries = parseStatus(
		await git(repository, [
			"status",
			"--porcelain=v1",
			"-z",
			"--untracked-files=all",
		]),
	);
	const staged = new Set<string>();
	const unstaged = new Set<string>();
	const untracked = new Set<string>();
	const conflicted = new Set<string>();
	for (const entry of entries) {
		if (entry.x === "?" && entry.y === "?") untracked.add(entry.path);
		else if (isConflict(entry.x, entry.y)) conflicted.add(entry.path);
		else {
			if (entry.x !== " " && entry.x !== "!") staged.add(entry.path);
			if (entry.y !== " " && entry.y !== "!") unstaged.add(entry.path);
		}
	}
	return {
		clean: staged.size + unstaged.size + untracked.size + conflicted.size === 0,
		staged: [...staged].sort(),
		unstaged: [...unstaged].sort(),
		untracked: [...untracked].sort(),
		conflicted: [...conflicted].sort(),
	};
}

function parseStatus(
	value: string,
): Array<{ x: string; y: string; path: string }> {
	const fields = value.split("\0");
	const entries: Array<{ x: string; y: string; path: string }> = [];
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index];
		if (!field) continue;
		const x = field[0] ?? " ";
		const y = field[1] ?? " ";
		entries.push({ x, y, path: field.slice(3) });
		if (x === "R" || x === "C") index++;
	}
	return entries;
}

function isConflict(x: string, y: string): boolean {
	return (
		x === "U" ||
		y === "U" ||
		(x === "A" && y === "A") ||
		(x === "D" && y === "D")
	);
}

async function listWorktrees(repository: string): Promise<GitWorktreeState[]> {
	const output = await git(repository, ["worktree", "list", "--porcelain"]);
	const repositoryReal = await realpath(repository);
	return output
		.trim()
		.split(/\n\n+/)
		.filter(Boolean)
		.map((block) => {
			const fields = new Map<string, string>();
			for (const line of block.split("\n")) {
				const [key, ...rest] = line.split(" ");
				fields.set(key ?? "", rest.join(" "));
			}
			const path = fields.get("worktree") ?? "";
			const branchRef = fields.get("branch");
			const branch = branchRef?.replace(/^refs\/heads\//, "");
			const managedRoot = resolve(repositoryReal, ".hitchquill", "worktrees");
			return {
				path,
				head: fields.get("HEAD"),
				branch,
				bare: fields.has("bare"),
				detached: fields.has("detached"),
				locked: fields.get("locked") || undefined,
				prunable: fields.get("prunable") || undefined,
				main: resolve(path) === repositoryReal,
				managed: resolve(path).startsWith(`${managedRoot}${sep}`),
				child: branch?.startsWith("hitchquill/") === true,
			};
		});
}

async function repositoryStateDigest(repository: string): Promise<string> {
	const maxUntrackedFileBytes = 64 * 1024 * 1024;
	const maxUntrackedTotalBytes = 256 * 1024 * 1024;
	const pathspec = ["--", ".", ":(exclude).hitchquill"];
	const status = await git(repository, [
		"status",
		"--porcelain=v1",
		"-z",
		"--untracked-files=all",
		...pathspec,
	]);
	const tracked = await git(repository, [
		"diff",
		"--binary",
		"HEAD",
		...pathspec,
	]);
	const staged = await git(repository, [
		"diff",
		"--cached",
		"--binary",
		"HEAD",
		...pathspec,
	]);
	const untracked = parseNul(
		await git(repository, [
			"ls-files",
			"--others",
			"--exclude-standard",
			"-z",
			...pathspec,
		]),
	);
	const hash = createHash("sha256")
		.update(status)
		.update(tracked)
		.update(staged);
	let untrackedBytes = 0;
	for (const path of untracked.sort()) {
		const absolute = resolve(repository, path);
		if (!within(repository, absolute))
			throw new Error("untracked path escaped repository");
		const metadata = await lstat(absolute);
		hash.update(path).update("\0");
		if (metadata.isSymbolicLink()) hash.update(await readlink(absolute));
		else if (metadata.isFile()) {
			if (metadata.size > maxUntrackedFileBytes)
				throw new Error(
					`untracked file is too large to verify safely: ${path}`,
				);
			untrackedBytes += metadata.size;
			if (untrackedBytes > maxUntrackedTotalBytes)
				throw new Error("untracked files exceed the verification byte limit");
			const file = await open(absolute, "r");
			try {
				const buffer = Buffer.allocUnsafe(64 * 1024);
				while (true) {
					const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
					if (bytesRead === 0) break;
					hash.update(buffer.subarray(0, bytesRead));
				}
			} finally {
				await file.close();
			}
		}
	}
	return hash.digest("hex");
}

function digest(value: unknown): string {
	return createHash("sha256")
		.update(typeof value === "string" ? value : JSON.stringify(value))
		.digest("hex");
}

function parseNul(value: string): string[] {
	return value.split("\0").filter(Boolean);
}

function upstreamRemote(upstream?: string): string | undefined {
	if (!upstream) return undefined;
	const slash = upstream.indexOf("/");
	return slash > 0 ? upstream.slice(0, slash) : undefined;
}

/** The branch a remote's HEAD points at, as `<remote>/<branch>`. */
async function remoteDefaultBranch(
	repository: string,
	remote: string,
): Promise<string | undefined> {
	const result = await gitResult(repository, [
		"symbolic-ref",
		"--quiet",
		"--short",
		`refs/remotes/${remote}/HEAD`,
	]);
	return result.code === 0 ? result.stdout.trim() || undefined : undefined;
}

function assertBranchName(value: string): void {
	if (
		!value ||
		/[\s~^:?*[\\]/.test(value) ||
		value.startsWith("-") ||
		value.includes("..")
	)
		throw new Error("invalid branch name");
}

function assertRemoteName(value: string): void {
	// A leading `-` would be read by git as an option, not a remote.
	if (!/^[a-zA-Z0-9._][a-zA-Z0-9._-]*$/.test(value))
		throw new Error("invalid remote name");
}

/** A branch, tag or commit given by the caller. A leading `-` would be read by
 * git as an option (`--upload-pack=...`), and a newline or NUL cannot be part
 * of a name. */
function assertRevision(value: string, label = "revision"): void {
	if (!value || value.startsWith("-") || /[\0\r\n]/.test(value))
		throw new Error(`invalid ${label}`);
}

function assertTaskId(value: string): void {
	if (!/^[a-zA-Z0-9._-]+$/.test(value) || value === "." || value === "..")
		throw new Error("invalid worktree task id");
}

function within(root: string, target: string): boolean {
	const resolvedRoot = resolve(root);
	const resolvedTarget = resolve(target);
	return (
		resolvedTarget === resolvedRoot ||
		resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
	);
}

function git(
	cwd: string,
	args: string[],
	input?: string,
	environment: Record<string, string> = {},
): Promise<string> {
	return gitResult(cwd, args, input, environment).then((result) => {
		if (result.code !== 0)
			throw new Error(
				`git ${args[0] ?? "command"} failed: ${result.stderr.trim()}`,
			);
		return result.stdout;
	});
}

/** A git call that has not finished by now is stuck (a credential prompt, a
 * dead remote). Pushes and fetches over slow links get the full time. */
const GIT_TIMEOUT_MS = 5 * 60_000;
/** The most standard output one call may produce before it is stopped. */
const GIT_MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const GIT_MAX_STDERR_BYTES = 1024 * 1024;

/** Runs git without a shell or a terminal prompt, with a time limit and an
 * output limit. Exported for tests. */
export function gitResult(
	cwd: string,
	args: string[],
	input?: string,
	environment: Record<string, string> = {},
	options: { timeoutMs?: number; maxStdoutBytes?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn("git", args, {
			cwd,
			// No prompt can be answered here: fail instead of waiting for one.
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...environment },
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		});
		const stdout: Buffer[] = [];
		let stdoutBytes = 0;
		let stderr = "";
		let settled = false;
		const settle = (action: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			action();
		};
		const stop = (reason: Error) => {
			settle(() => reject(reason));
			child.kill("SIGTERM");
			setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
		};
		const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
		const timer = setTimeout(
			() =>
				stop(
					new Error(
						`git ${args[0] ?? "command"} timed out after ${Math.round(timeoutMs / 1000)}s`,
					),
				),
			timeoutMs,
		);
		const maxStdout = options.maxStdoutBytes ?? GIT_MAX_STDOUT_BYTES;
		child.stdout.on("data", (chunk: Buffer) => {
			if (settled) return;
			stdoutBytes += chunk.length;
			if (stdoutBytes > maxStdout) {
				stop(
					new Error(
						`git ${args[0] ?? "command"} produced more than ${Math.round(maxStdout / 1048576)} MB of output`,
					),
				);
				return;
			}
			stdout.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < GIT_MAX_STDERR_BYTES) stderr += chunk.toString();
		});
		child.once("error", (error) => settle(() => reject(error)));
		child.once("close", (code) =>
			settle(() =>
				resolvePromise({
					code: code ?? -1,
					stdout: Buffer.concat(stdout).toString(),
					stderr,
				}),
			),
		);
		// git can exit before it has read its input; that is an EPIPE on stdin,
		// and with no listener it would be an uncaught exception.
		child.stdin.on("error", () => undefined);
		if (input !== undefined) child.stdin.write(input);
		child.stdin.end();
	});
}
