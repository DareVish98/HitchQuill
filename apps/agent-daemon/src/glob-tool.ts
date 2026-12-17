import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** A glob as a regular expression over `/`-separated relative paths.
 * `**` crosses folders, `*` and `?` do not, `{a,b}` and `[abc]` work. */
export function globToRegExp(pattern: string): RegExp {
	let source = "";
	let braces = 0;
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index] ?? "";
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				// `**/` also matches nothing, so `**/x` finds `x` at the top.
				const slash = pattern[index + 2] === "/";
				source += slash ? "(?:.*/)?" : ".*";
				index += slash ? 2 : 1;
			} else source += "[^/]*";
		} else if (char === "?") source += "[^/]";
		else if (char === "{") {
			braces++;
			source += "(?:";
		} else if (char === "}" && braces > 0) {
			braces--;
			source += ")";
		} else if (char === "," && braces > 0) source += "|";
		else if (char === "[") {
			const close = pattern.indexOf("]", index + 1);
			if (close < 0) source += "\\[";
			else {
				const body = pattern.slice(index + 1, close).replace(/^!/, "^");
				source += `[${body.replace(/\\/g, "\\\\")}]`;
				index = close;
			}
		} else source += char.replace(/[.+^$()|\\/]/g, "\\$&");
	}
	// An unclosed `{` would leave the group open; treat the pattern as literal.
	if (braces > 0)
		return new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
	return new RegExp(`^${source}$`);
}

export type GlobResult = {
	matches: Array<{ path: string; modified: string }>;
	/** True when more files matched than `limit`, or the walk was cut short. */
	truncated: boolean;
	scanned: number;
};

const MAX_SCANNED = 60_000;

/**
 * Files under `root` whose path (relative to `root`, with `/`) matches
 * `pattern`, newest first. Skips folders named in `exclude` (dependencies,
 * build output, .git) and follows no symbolic links.
 */
export async function findFiles(
	root: string,
	pattern: string,
	options: { exclude: readonly string[]; limit: number },
): Promise<GlobResult> {
	// A pattern with no slash matches a file name anywhere below the folder.
	const normalized = pattern.replace(/^\.\//, "");
	const expression = globToRegExp(
		normalized.includes("/") ? normalized : `**/${normalized}`,
	);
	const found: Array<{ path: string; modified: number }> = [];
	let scanned = 0;
	let cut = false;
	const walk = async (directory: string): Promise<void> => {
		if (cut) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (cut) return;
			if (entry.isSymbolicLink()) continue;
			const full = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (!options.exclude.includes(entry.name)) await walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			if (++scanned > MAX_SCANNED) {
				cut = true;
				return;
			}
			const path = relative(root, full).split(sep).join("/");
			if (!expression.test(path)) continue;
			let modified = 0;
			try {
				modified = (await stat(full)).mtimeMs;
			} catch {
				/* a file that vanished mid-walk sorts last */
			}
			found.push({ path, modified });
		}
	};
	await walk(root);
	found.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
	return {
		matches: found.slice(0, options.limit).map((file) => ({
			path: file.path,
			modified: new Date(file.modified).toISOString(),
		})),
		truncated: cut || found.length > options.limit,
		scanned,
	};
}
