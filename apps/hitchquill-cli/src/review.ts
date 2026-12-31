// The agent review `hqai review` and `/review` in a chat run: the same
// read-only prompt, with the repository's own review rules.
import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

export const REVIEW_MODES = ["quick", "deep", "security"] as const;
export const REVIEW_SCOPES = ["branch", "staged", "uncommitted"] as const;
export type ReviewMode = (typeof REVIEW_MODES)[number];
export type ReviewScope = (typeof REVIEW_SCOPES)[number];

/** The prompt for one review. */
export function reviewPrompt(input: {
	mode: ReviewMode;
	scope: ReviewScope;
	base?: string;
	rules?: string;
	objective?: string;
}): string {
	const against =
		input.scope === "branch" ? ` against ${input.base ?? "HEAD~1"}` : "";
	return `Perform a ${input.mode} agent review of the ${input.scope} diff${against}. Report only actionable findings on changed lines. For every finding include path, changed-line number, severity, title, explanation, stable surrounding code context, and a proposed fix. Deduplicate repeated root causes and mark anchors that became stale. Do not mutate files or publish remote comments.${input.rules ? `\n\nRepository review instructions:\n${input.rules}` : ""}${input.objective ? `\n\nAdditional review objective: ${input.objective}` : ""}`;
}

/** `/review [quick|deep|security] [branch|staged|uncommitted] [--base REF] [objective…]`. */
export function parseReviewArgs(args: readonly string[]): {
	mode: ReviewMode;
	scope: ReviewScope;
	base?: string;
	objective?: string;
} {
	let mode: ReviewMode = "quick";
	let scope: ReviewScope = "uncommitted";
	let base: string | undefined;
	const rest: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if ((REVIEW_MODES as readonly string[]).includes(arg))
			mode = arg as ReviewMode;
		else if ((REVIEW_SCOPES as readonly string[]).includes(arg))
			scope = arg as ReviewScope;
		else if (arg === "--base" && args[index + 1]) {
			base = args[index + 1];
			scope = "branch";
			index += 1;
		} else if (arg) rest.push(arg);
	}
	return {
		mode,
		scope,
		...(base ? { base } : {}),
		...(rest.length ? { objective: rest.join(" ") } : {}),
	};
}

/** The repository's review rules (HITCHQUILL_REVIEW.md, .hitchquill/review.md,
 * BUGBOT.md), up to 12,000 characters in all. */
export async function loadReviewInstructions(
	workspace: string,
): Promise<string> {
	const root = await realpath(workspace);
	const sections: string[] = [];
	let remaining = 12_000;
	for (const path of [
		"HITCHQUILL_REVIEW.md",
		".hitchquill/review.md",
		"BUGBOT.md",
	]) {
		try {
			const actual = await realpath(resolve(root, path));
			if (actual !== root && !actual.startsWith(`${root}${sep}`)) continue;
			const info = await stat(actual);
			if (!info.isFile()) continue;
			const content = (await readFile(actual, "utf8")).slice(0, remaining);
			if (!content) continue;
			sections.push(`### ${path}\n${content}`);
			remaining -= content.length;
			if (remaining <= 0) break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return sections.join("\n\n");
}
