import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Runs git the way a bystander should. Commands like `git status` and
 * `git diff HEAD` quietly refresh and rewrite `.git/index`; Code's own Git
 * extension watches that file, so every HitchQuill refresh made it re-scan the
 * repository and flash its spinner on the Source Control icon. With
 * `--no-optional-locks` stops that for `status`, but `git diff` still rewrites
 * the index; use the plumbing `git diff-index` (add -M for rename detection)
 * to compare the working tree to a commit without touching it.
 */
export function gitReadOnly(
	args: string[],
	options: {
		cwd?: string;
		timeout?: number;
		maxBuffer?: number;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync("git", ["--no-optional-locks", ...args], {
		...options,
		env: { ...process.env, ...options.env, GIT_OPTIONAL_LOCKS: "0" },
	});
}
