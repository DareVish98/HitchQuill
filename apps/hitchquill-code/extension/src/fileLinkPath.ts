import { existsSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";

/** Tool/diff paths may be relative to the workspace or include a worktree's
 * directory name even when that worktree is already the chat's active root. */
export function resolveChatFileLinkPath(
	requested: string,
	roots: readonly (string | undefined)[],
): string | undefined {
	if (isAbsolute(requested)) return resolve(requested);
	const available = roots.filter((root): root is string => Boolean(root));
	for (const root of available) {
		const direct = resolve(root, requested);
		if (existsSync(direct)) return direct;
		const prefix = `${basename(root)}/`;
		if (requested.startsWith(prefix)) {
			const inside = resolve(root, requested.slice(prefix.length));
			if (existsSync(inside)) return inside;
		}
	}
	return available[0] ? resolve(available[0], requested) : undefined;
}
