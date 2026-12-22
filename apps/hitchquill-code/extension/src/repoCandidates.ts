/**
 * The repositories HitchQuill has worked in, read from the daemon registries
 * without the editor: HitchQuill Code's city list and the HitchQuill app both
 * start from here, so the two show the same cities.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Whether a folder is under the system's temporary folders. */
export function isTemporaryFolder(
	folder: string,
	temp: string = tmpdir(),
): boolean {
	const bases = new Set(
		[temp, "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].flatMap(
			(base) => {
				const trimmed = base.replace(/[\\/]+$/, "");
				// macOS: /var/folders/... is /private/var/folders/...
				return trimmed.startsWith("/var/")
					? [trimmed, `/private${trimmed}`]
					: [trimmed];
			},
		),
	);
	const path = folder.replace(/[\\/]+$/, "");
	return [...bases].some(
		(base) =>
			base &&
			(path === base ||
				path.startsWith(`${base}/`) ||
				path.startsWith(`${base}\\`)),
	);
}
/** The daemon registries that name repositories worked in: HitchQuill's, and
 * Tandem's for people moving from it (its repos are cities too; a repo's
 * daemon copies its Tandem chats across the first time it starts). A test or
 * second install that moves HitchQuill's state elsewhere sees only that. */
export function registryDirs(): string[] {
	const own = join(
		process.env.HITCHQUILL_STATE_HOME ?? homedir(),
		".hitchquill",
		"daemon",
	);
	const tandemHome =
		process.env.TANDEM_STATE_HOME ??
		(process.env.HITCHQUILL_STATE_HOME ? undefined : homedir());
	return tandemHome ? [own, join(tandemHome, ".tandem", "daemon")] : [own];
}
/** Whether a folder keeps chats: HitchQuill's store, or Tandem's not yet
 * copied across. */
export function hasSessionStore(repoRoot: string): boolean {
	return [".hitchquill", ".tandem"].some(
		(folder) =>
			existsSync(join(repoRoot, folder, "sessions.json")) ||
			existsSync(join(repoRoot, folder, "sessions", "index.json")),
	);
}

/**
 * Folders the daemon registries name that keep chats (stale entries never
 * start a daemon), and those whose store the current key cannot read.
 */
export async function registeredRepoRoots(): Promise<{
	roots: string[];
	unreadable: string[];
}> {
	const roots = new Set<string>();
	const unreadable = new Set<string>();
	// The same registry repoCities reads: a test or a second install that
	// moves HitchQuill's state elsewhere never sees this machine's repos.
	for (const registryDir of registryDirs()) {
		for (const name of await readdir(registryDir).catch(() => [])) {
			if (!name.endsWith(".json") || name.includes(".tmp")) continue;
			try {
				const value = JSON.parse(
					await readFile(join(registryDir, name), "utf8"),
				) as {
					workspace?: unknown;
					startupFailureCode?: unknown;
					startupFailureKeyId?: unknown;
				};
				if (typeof value.workspace !== "string") continue;
				const repoRoot = value.workspace;
				// A marker without a key is from before keys were recorded and may
				// be out of date: that folder is tried again, not written off.
				if (
					value.startupFailureCode === "SESSION_STORE_KEY_MISMATCH" &&
					typeof value.startupFailureKeyId === "string"
				) {
					unreadable.add(repoRoot);
					continue;
				}
				if (hasSessionStore(repoRoot)) roots.add(repoRoot);
			} catch {
				// Ignore one partially-written or stale registry entry.
			}
		}
	}
	return { roots: [...roots], unreadable: [...unreadable] };
}

/** The repositories the app shows as cities: worked in, readable, and not a
 * scratch folder under the system's temporary folders. */
export async function knownRepoRoots(): Promise<string[]> {
	const { roots, unreadable } = await registeredRepoRoots();
	const skip = new Set(unreadable);
	return roots.filter((root) => !skip.has(root) && !isTemporaryFolder(root));
}
