import { join, resolve, sep } from "node:path";

/**
 * Plain folders a chat can work in when there is no git repository to give it
 * a worktree: a business chat's own folder under ~/HitchQuill, and the folders of
 * an orchestration's steps. Pure helpers, so the rules can be tested without a
 * server.
 */

/** A name that is safe as one folder: lowercase words, short, never empty. */
export function folderSlug(
	text: string | undefined,
	fallback = "chat",
): string {
	const slug = (text ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/g, "");
	return slug || fallback;
}

/** True when `path` is `root` itself or inside it, after normalising `..`. */
export function isInside(path: string, root: string): boolean {
	const target = resolve(path);
	const base = resolve(root);
	return target === base || target.startsWith(`${base}${sep}`);
}

/** True when `path` is strictly inside one of `roots` (not a root itself). */
export function isStrictlyInsideAny(
	path: string,
	roots: readonly string[],
): boolean {
	const target = resolve(path);
	return roots.some((root) => target.startsWith(`${resolve(root)}${sep}`));
}

/**
 * Where one step of an orchestration works when there is no repository:
 * `<base>/<orchestration>-<parent id>/<step>-<step id>`. The steps of one
 * orchestration sit side by side, so the person (and the parent) can open them
 * together, and each step has a folder of its own to write into.
 */
export function stepFolderPath(input: {
	base: string;
	parentTitle: string | undefined;
	parentId: string;
	stepTitle: string;
	stepId: string;
}): string {
	return join(
		input.base,
		`${folderSlug(input.parentTitle, "orchestration")}-${input.parentId.slice(0, 8)}`,
		`${folderSlug(input.stepTitle, "step")}-${input.stepId.slice(0, 8)}`,
	);
}
