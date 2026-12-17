import { cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";

/**
 * HitchQuill was called Tandem, and Tandem Code was a separate app with its own
 * profile. On first start, HitchQuill takes over what that profile held: the
 * extension's stored files (scheduled tasks, saved keys, drafts) and the user's
 * settings, with `tandem.*` keys renamed to `hitchquill.*`. It only copies, so a
 * Tandem install beside it keeps working, and it never overwrites a value the
 * person has already set in HitchQuill.
 */

const LEGACY_APP = "Tandem Code";
const LEGACY_EXTENSION_ID = "tandem-dev.tandem";
export const MIGRATED_KEY = "hitchquill.migratedFromTandem";

/** Tandem Code's `User` folder on this platform. */
export function legacyUserDir(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	if (platform === "darwin")
		return join(home, "Library", "Application Support", LEGACY_APP, "User");
	if (platform === "win32")
		return join(
			env.APPDATA ?? join(home, "AppData", "Roaming"),
			LEGACY_APP,
			"User",
		);
	return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), LEGACY_APP, "User");
}

/**
 * What is not copied: Tandem's own downloaded app updates (every version it
 * ever fetched, often many gigabytes) and its updater's state. They belong to
 * Tandem's updater, and copying them blocked HitchQuill's first start.
 */
const SKIPPED = new Set(["updates", "update-state.json"]);

/**
 * Copies Tandem's extension storage into HitchQuill's when HitchQuill's is
 * missing or empty. Synchronous, so it is done before anything reads it.
 */
export function copyLegacyGlobalStorage(
	globalStoragePath: string,
	legacyUser: string = legacyUserDir(),
): boolean {
	try {
		const legacy = join(legacyUser, "globalStorage", LEGACY_EXTENSION_ID);
		if (!existsSync(legacy)) return false;
		if (existsSync(globalStoragePath) && readdirSync(globalStoragePath).length)
			return false;
		cpSync(legacy, globalStoragePath, {
			recursive: true,
			force: false,
			filter: (from) => {
				const top = relative(legacy, from).split(sep)[0];
				return !SKIPPED.has(top);
			},
		});
		return true;
	} catch {
		return false;
	}
}

/** JSON with comments and trailing commas, as the editor writes settings.json. */
export function parseJsonc(text: string): unknown {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		const next = text[i + 1];
		if (inString) {
			out += c;
			if (c === "\\") out += text[++i] ?? "";
			else if (c === '"') inString = false;
		} else if (c === '"') {
			inString = true;
			out += c;
		} else if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i++;
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Tandem Code's user settings, keys renamed for HitchQuill. Empty when there
 * are none or they cannot be read. */
export function legacySettings(
	legacyUser: string = legacyUserDir(),
): Record<string, unknown> {
	try {
		const parsed = parseJsonc(
			readFileSync(join(legacyUser, "settings.json"), "utf8"),
		);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const renamed: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(parsed)) {
			renamed[key.replace(/^tandem\./, "hitchquill.")] = value;
		}
		return renamed;
	} catch {
		return {};
	}
}

/** What settings migration needs from the editor, kept narrow so it is testable. */
export interface SettingsTarget {
	isSetGlobally(key: string): boolean;
	setGlobally(key: string, value: unknown): Promise<void>;
}
export interface MigrationMemory {
	get(key: string): unknown;
	update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

/** Applies Tandem Code's user settings once. Returns the keys it set. */
export async function migrateLegacySettings(
	target: SettingsTarget,
	memory: MigrationMemory,
	settings: Record<string, unknown> = legacySettings(),
): Promise<string[]> {
	if (memory.get(MIGRATED_KEY)) return [];
	const applied: string[] = [];
	for (const [key, value] of Object.entries(settings)) {
		if (target.isSetGlobally(key)) continue;
		try {
			await target.setGlobally(key, value);
			applied.push(key);
		} catch {
			// A setting no installed extension declares cannot be written; skip it.
		}
	}
	await memory.update(MIGRATED_KEY, true);
	return applied;
}
