import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_EXCLUSIONS } from "@hitchquill/core";

const TOP_LEVEL_LIMIT = 60;
const CHILD_LIMIT = 12;
const LINE_LIMIT = 120;

type Entry = { name: string; directory: boolean };

async function entries(directory: string): Promise<Entry[]> {
	try {
		return (await readdir(directory, { withFileTypes: true }))
			.filter(
				(entry) =>
					!DEFAULT_EXCLUSIONS.includes(entry.name) &&
					!entry.name.startsWith("."),
			)
			.map((entry) => ({ name: entry.name, directory: entry.isDirectory() }))
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}

/**
 * A short two-level outline of the workspace, offered with the first message
 * of a chat so the model need not spend a round trip listing the root and its
 * main folders before it can read anything.
 */
export async function workspaceLayout(root: string): Promise<string> {
	const top = (await entries(root)).slice(0, TOP_LEVEL_LIMIT);
	const children = await Promise.all(
		top.map((entry) =>
			entry.directory ? entries(join(root, entry.name)) : Promise.resolve([]),
		),
	);
	const lines: string[] = [];
	top.forEach((entry, index) => {
		lines.push(entry.directory ? `${entry.name}/` : entry.name);
		const inside = children[index] ?? [];
		for (const child of inside.slice(0, CHILD_LIMIT))
			lines.push(`  ${child.name}${child.directory ? "/" : ""}`);
		if (inside.length > CHILD_LIMIT)
			lines.push(`  … ${inside.length - CHILD_LIMIT} more`);
	});
	return lines.slice(0, LINE_LIMIT).join("\n");
}
