/**
 * The `hqai` command in a terminal, like `claude`: links in ~/.local/bin to the
 * launcher this app ships (dist/hqai, scripts/build.mjs), so updating the app
 * updates the CLI. HitchQuill Code is retired: its links (to its bundled
 * launcher, or the small shim scripts it wrote) are taken over; anything else
 * already using a name is left alone.
 */
import {
	lstat,
	mkdir,
	readFile,
	readlink,
	rename,
	symlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const CLI_NAMES = ["hqai", "hitchquill", "hitchq", "hquill"] as const;

/** A link or script that HitchQuill (either app) put there, and may replace. */
const OURS_LINK =
	/[\\/](?:extensions[\\/]hitchquill[\\/]cli[\\/]hqai|Contents[\\/]Resources[\\/]app[\\/]dist[\\/]hqai)$/;
const SHIM_MARKER = "# hitchquill-shim-version:";

export type CliLinkResult = {
	name: string;
	status: "installed" | "updated" | "current" | "foreign" | "error";
	detail?: string;
};

async function linkOne(path: string, launcher: string): Promise<CliLinkResult> {
	const name = path.slice(dirname(path).length + 1);
	let existed = false;
	try {
		const info = await lstat(path);
		existed = true;
		if (info.isSymbolicLink()) {
			const target = await readlink(path);
			if (resolve(dirname(path), target) === resolve(launcher))
				return { name, status: "current" };
			if (!OURS_LINK.test(target))
				return { name, status: "foreign", detail: `links to ${target}` };
		} else if (info.isFile() && info.size < 8_192) {
			const text = await readFile(path, "utf8");
			if (!text.split("\n", 4).some((line) => line.startsWith(SHIM_MARKER)))
				return { name, status: "foreign", detail: "already exists" };
		} else return { name, status: "foreign", detail: "already exists" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			return { name, status: "error", detail: (error as Error).message };
	}
	// A new link beside it, then moved over it: never a moment with no command.
	const temporary = join(dirname(path), `.${name}.${process.pid}.tmp`);
	try {
		await mkdir(dirname(path), { recursive: true });
		await symlink(launcher, temporary);
		await rename(temporary, path);
	} catch (error) {
		return { name, status: "error", detail: (error as Error).message };
	}
	return { name, status: existed ? "updated" : "installed" };
}

/** Points every CLI name at `launcher`, where HitchQuill may. Never throws. */
export async function linkCliCommands(
	launcher: string,
	binDir = join(homedir(), ".local", "bin"),
): Promise<CliLinkResult[]> {
	try {
		await lstat(launcher);
	} catch {
		return [];
	}
	const results: CliLinkResult[] = [];
	for (const name of CLI_NAMES)
		results.push(await linkOne(join(binDir, name), launcher));
	return results;
}
