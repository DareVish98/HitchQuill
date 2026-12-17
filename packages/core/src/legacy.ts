import { cpSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * HitchQuill was called Tandem. These helpers carry an existing Tandem setup
 * over once, so nobody loses their settings, chats or memory in the rename.
 * They only ever copy: the old files are left in place for a Tandem install
 * that still runs beside HitchQuill.
 */

const LEGACY_ENV_PREFIX = "TANDEM_";
const ENV_PREFIX = "HITCHQUILL_";

/** Gives every `TANDEM_*` variable to its `HITCHQUILL_*` name when that is
 * unset, so shell profiles, CI and deployments written for Tandem keep working.
 * Returns the names it filled in. */
export function adoptLegacyEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const adopted: string[] = [];
	for (const [key, value] of Object.entries(env)) {
		if (!key.startsWith(LEGACY_ENV_PREFIX) || value === undefined) continue;
		const name = ENV_PREFIX + key.slice(LEGACY_ENV_PREFIX.length);
		if (env[name] !== undefined) continue;
		env[name] = value;
		adopted.push(name);
	}
	return adopted;
}

/** Folders not worth copying: deleted files waiting to be emptied. */
const SKIP = new Set(["trash"]);

/**
 * Copies `legacyDir` to `dir` when `dir` does not exist (or is empty) and
 * `legacyDir` does. A marker file records where it came from. Returns true when
 * it copied. Never throws: a failed copy leaves HitchQuill starting fresh.
 */
export function migrateLegacyDir(dir: string, legacyDir: string): boolean {
	try {
		if (!existsSync(legacyDir)) return false;
		if (existsSync(dir) && readdirSync(dir).length > 0) return false;
		cpSync(legacyDir, dir, {
			recursive: true,
			errorOnExist: false,
			force: false,
			filter: (source) => !SKIP.has(source.slice(legacyDir.length + 1)),
		});
		writeFileSync(
			join(dir, ".migrated-from-tandem"),
			`${JSON.stringify({ from: legacyDir, at: new Date().toISOString() })}\n`,
		);
		return true;
	} catch {
		return false;
	}
}

/** `<root>/.hitchquill` from `<root>/.tandem`, for a home folder or a workspace. */
export function migrateLegacyStateFolder(root: string): boolean {
	return migrateLegacyDir(join(root, ".hitchquill"), join(root, ".tandem"));
}
