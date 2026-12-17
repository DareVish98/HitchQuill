/**
 * The words around "Rebase and push": what the confirmation dialog says before
 * anything changes, and how a failure is explained afterwards. Pure text, so
 * it can be read and tested without the editor.
 */

export type RebasePushDetails = {
	branch: string;
	remote: string;
	onto: string;
	expectedRemote: string;
	commits: number;
};

export function readRebasePushDetails(
	details: Record<string, unknown>,
): RebasePushDetails | undefined {
	const { branch, remote, onto, expectedRemote, commits } = details;
	if (
		typeof branch !== "string" ||
		typeof remote !== "string" ||
		typeof onto !== "string" ||
		typeof expectedRemote !== "string" ||
		typeof commits !== "number"
	)
		return undefined;
	return { branch, remote, onto, expectedRemote, commits };
}

const short = (sha: string) => sha.slice(0, 10);

/** The question; the dialog uses its first sentence as the title. */
export function rebasePushQuestion(details: RebasePushDetails): string {
	return `Rebase ${details.branch} onto ${details.onto} and force-push?`;
}

/** The body: what changes, and what protects the remote. */
export function rebasePushDetail(details: RebasePushDetails): string {
	const commits = `${details.commits} commit${details.commits === 1 ? "" : "s"}`;
	return [
		`This rewrites ${details.remote}/${details.branch}: your ${commits} get new hashes on top of ${details.onto}.`,
		`Safe to retry: the push only goes through if ${details.remote}/${details.branch} is still at ${short(details.expectedRemote)}. If someone pushed since, nothing is overwritten.`,
		"Your current head is kept at a backup ref, and a rebase that conflicts is undone, leaving the branch as it was.",
	].join("\n\n");
}

export const REBASE_PUSH_CONFIRM = "Rebase and push";

export type RebasePushResult = {
	changed?: boolean;
	branch?: string;
	commit?: string;
	previousCommit?: string;
	backupRef?: string;
};

export function rebasePushSuccess(result: RebasePushResult): string {
	if (!result.changed)
		return `${result.branch ?? "The branch"} was already up to date, so nothing was pushed.`;
	return `Rebased and pushed ${result.branch ?? "the branch"}${
		result.commit ? ` (now ${short(result.commit)})` : ""
	}.`;
}

export type RebasePushFailure = {
	/** Plain-language message for the notification. */
	message: string;
	/** Set when the old head was saved and the user may want it. */
	backupRef?: string;
};

/** Turns the daemon's error into something a person can act on. */
export function explainRebasePushFailure(error: unknown): RebasePushFailure {
	const text = error instanceof Error ? error.message : String(error);
	const backup = /kept at (refs\/hitchquill\/rebase-backup\/[0-9a-f-]+)/.exec(
		text,
	);
	if (/push was refused/.test(text))
		return {
			message:
				"Someone pushed to this branch after you confirmed, so the push was refused and nothing on the remote changed. Your branch is rebased locally. Fetch, look at their commit, then run Rebase and push again.",
			backupRef: backup?.[1],
		};
	if (/rebase onto .* failed and was aborted/.test(text))
		return {
			message:
				"The rebase hit conflicts and was undone. Your branch is exactly as it was. Rebase it by hand to resolve them.",
		};
	if (/stale Git proposal/.test(text))
		return {
			message:
				"The workspace changed after the dialog opened, so nothing was done. Run Rebase and push again.",
		};
	return { message: text.replace(/^git [\w-]+ failed: /, "") };
}
