import { createHash } from "node:crypto";

const MAX_WORDS = 5;
const MAX_SLUG = 40;

/**
 * Folder and branch name for a background sub-agent's worktree, built from
 * the task description so it reads as `task-fix-linker-contract-tests-3f9a`
 * rather than the model's tool-call id. The `task-` prefix is what the
 * picker and cleanup use to recognise automatic worktrees, and the short
 * hash of the tool-call id keeps two tasks with the same description apart.
 */
export function taskWorktreeName(
	description: string | undefined,
	toolCallId: string,
): string {
	const words =
		(description ?? "")
			.toLowerCase()
			.match(/[a-z0-9]+/g)
			?.slice(0, MAX_WORDS) ?? [];
	const slug = words.join("-").slice(0, MAX_SLUG).replace(/-+$/, "");
	const suffix = createHash("sha256")
		.update(toolCallId)
		.digest("hex")
		.slice(0, 4);
	return slug ? `task-${slug}-${suffix}` : `task-${suffix}`;
}
