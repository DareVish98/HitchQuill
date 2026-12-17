// Pure helpers behind the chat's work-location picker. No `vscode` import, so
// the message-level behaviour stays unit-testable.
import {
	type PromptWorkLocation,
	promptWorkLocationFor,
	type WorkLocationChoice,
} from "./workLocation";

/**
 * Work-location fields for a prompt. A pre-send "existing worktree" choice has
 * no session to call setWorkLocation on yet, so it travels with the first
 * prompt as mode "existing" plus the worktree path (or its branch when the path
 * would not fit the protocol's 200-character name field).
 */
export function promptLocationOptions(
	choice: WorkLocationChoice | undefined,
	settings: { worktreeDefault: "new" | "shared"; branchPrefix: string },
	hasLocation: boolean,
): PromptWorkLocation {
	const base = promptWorkLocationFor(choice, settings);
	if (hasLocation || choice?.mode !== "existing") return base;
	const reference =
		choice.existingPath && choice.existingPath.length <= 200
			? choice.existingPath
			: choice.existingBranch;
	if (!reference) return base;
	return { ...base, mode: "existing", worktreeName: reference };
}

/** Daemon errors that belong next to the "I'll name it" field. */
export function isWorktreeNameError(message: string): boolean {
	return /worktree name|invalid worktree|already exists|already checked out/i.test(
		message,
	);
}

/** True when the daemon refused because another chat is using the worktree. */
export function isWorktreeInUseError(message: string): boolean {
	return /in use by another active chat/i.test(message);
}
