/**
 * What a cloud task starts from, in a line the person can read before or just
 * after it starts. A task starts from the branch the chat is on, with what is
 * uncommitted there; a branch far behind the default branch is the thing worth
 * saying out loud (the work was probably planned against newer code).
 */

/** A branch this many commits behind the default branch is called out. */
export const FAR_BEHIND_COMMITS = 50;

export type CloudBase = {
	branch?: string;
	defaultBranch?: string;
	behindDefault?: number;
	/** Uncommitted files the task's snapshot carries. */
	uncommitted?: number;
};

export function isFarBehind(base: CloudBase): boolean {
	return (base.behindDefault ?? 0) >= FAR_BEHIND_COMMITS;
}

const plural = (count: number, word: string): string =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

/** "Starts from codex/x, 427 commits behind main, with 21 uncommitted files." */
export function describeBase(base: CloudBase): string {
	const parts = [
		base.branch
			? `starts from ${base.branch}`
			: "starts from your current work",
	];
	if (base.behindDefault && base.defaultBranch)
		parts.push(
			`${plural(base.behindDefault, "commit")} behind ${base.defaultBranch}`,
		);
	if (base.uncommitted)
		parts.push(`with ${plural(base.uncommitted, "uncommitted file")}`);
	const text = parts.join(", ");
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/** What a cloud task starts from. */
export type CloudBaseChoice = "branch" | "main" | "rebased";

export type CloudBaseOption = {
	value: CloudBaseChoice;
	label: string;
	description: string;
};

/**
 * The options offered when the branch is far behind the default branch. Only the
 * third changes this checkout: it rebases the branch onto the default branch.
 */
export function baseChoices(base: CloudBase): CloudBaseOption[] {
	const main = base.defaultBranch ?? "main";
	const branch = base.branch ?? "this branch";
	const uncommitted = base.uncommitted
		? ` and ${plural(base.uncommitted, "uncommitted file")}`
		: "";
	return [
		{
			value: "main",
			label: `Start from ${main} (a fresh branch)`,
			description: `Up to date and clean, without ${branch}'s work or your uncommitted files. Its merge request goes into ${main}.`,
		},
		{
			value: "branch",
			label: "This branch, as it is now",
			description: `${branch}${base.behindDefault ? `, ${plural(base.behindDefault, "commit")} behind ${main}` : ""}${uncommitted}. Its merge request goes into ${branch}.`,
		},
		{
			value: "rebased",
			label: `This branch, updated from ${main} first`,
			description: `This chat's branch is rebased onto ${main} first (the old branch is kept as a backup ref, uncommitted files are kept), then the task starts from it. Stops, changing nothing, if it conflicts. Its merge request shows only what the task changed.`,
		},
	];
}
