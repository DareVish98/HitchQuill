/** Branch names for a cloud task: readable, and tied to the work it came from,
 * not `hitchquill/<GUID>`. */

/** The names a repository's own trunk usually has. A task is never named from
 * these; it gets `cloud/<what it does>` instead. */
const TRUNK = /^(main|master|develop|development|trunk|HEAD)$/i;

export function isTrunkBranch(name: string | undefined): boolean {
	return !name || TRUNK.test(name);
}

/** The first few words of what the task is for, as a branch-safe slug. */
export function branchSlug(text: string, maxLength = 40): string {
	const words = text
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^a-z0-9]+/g, " ")
		.trim()
		.split(" ")
		.filter(Boolean)
		// Words that carry nothing in a name.
		.filter(
			(word) => !["a", "an", "the", "to", "of", "and", "please"].includes(word),
		)
		.slice(0, 6);
	let slug = words.join("-");
	if (slug.length > maxLength)
		slug = slug.slice(0, maxLength).replace(/-[^-]*$/, "");
	return slug.replace(/^-+|-+$/g, "") || "task";
}

export type CloudBranchNames = {
	/** Where the task's work goes. */
	taskBranch: string;
	/** Where a snapshot of the person's work in progress is pushed, when there
	 * is one. */
	startBranch: string;
};

/**
 * `<the chat's branch>-cloud-<what it does>` (so a ticket in the branch name
 * carries over), or `cloud/<what it does>` when the chat is on the trunk or on
 * no branch. A name the remote already has gets `-2`, `-3`…: a task never
 * takes over a branch that exists.
 */
export async function chooseCloudBranches(input: {
	currentBranch?: string;
	objective: string;
	/** Whether the remote already has a branch of this name. */
	exists: (name: string) => Promise<boolean>;
}): Promise<CloudBranchNames> {
	const slug = branchSlug(input.objective);
	const stem = isTrunkBranch(input.currentBranch)
		? `cloud/${slug}`
		: `${input.currentBranch}-cloud-${slug}`
				.slice(0, 100)
				.replace(/[-./]+$/, "");
	for (let n = 1; n <= 9; n++) {
		const taskBranch = n === 1 ? stem : `${stem}-${n}`;
		const startBranch = `${taskBranch}-start`;
		if (!(await input.exists(taskBranch)) && !(await input.exists(startBranch)))
			return { taskBranch, startBranch };
	}
	// Nine of the same name: fall back to something certainly new.
	const unique = Date.now().toString(36);
	return {
		taskBranch: `${stem}-${unique}`,
		startBranch: `${stem}-${unique}-start`,
	};
}

/** What `/cloud` knows about the branch the chat is on. */
export type LocalBranchInfo = {
	/** The branch the chat's worktree is on; none when detached. */
	branch?: string;
	/** The remote's default branch (main, master…), when it can be found. */
	defaultBranch?: string;
	/** The remote has a branch of that name. */
	remoteHasBranch: boolean;
	/** How many commits the remote's default branch has that this one does
	 * not, after fetching it just now. */
	behindDefault?: number;
};

/** Where a task's merge request should point: the branch the chat was on when
 * the remote has it, else the snapshot of the chat's work (the thing the task
 * started from), else the remote's default branch. */
export function chooseMergeTarget(input: {
	branch?: string;
	defaultBranch?: string;
	remoteHasBranch: boolean;
	/** The snapshot branch pushed for this task, when there was one. */
	snapshotBranch?: string;
}): string | undefined {
	const feature = !isTrunkBranch(input.branch);
	if (feature && input.remoteHasBranch && input.branch) return input.branch;
	if (input.snapshotBranch) return input.snapshotBranch;
	return input.defaultBranch;
}
