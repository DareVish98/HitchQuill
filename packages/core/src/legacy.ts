import {
	cpSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";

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

/** Not worth copying: deleted files waiting to be emptied, and Tandem's own
 * running daemons and their locks (HitchQuill finds its daemons by the files
 * in `daemon/`, so a copy would point it at Tandem's). */
const SKIP = new Set(["trash", "daemon", "locks"]);
/** Rotated audit logs (`audit.jsonl.<n>`): often hundreds of megabytes, only
 * ever read where they are, so they stay in the Tandem folder. */
const skipped = (name: string) =>
	SKIP.has(name) || /^audit\.jsonl\.\d+$/.test(name);
const MARKER = ".migrated-from-tandem";
/** Chat history: the index, the per-chat files and the run database belong
 * together, so they come over as a set or not at all. */
const HISTORY = [
	"sessions.json",
	"sessions",
	"session-events.sqlite",
	"session-events.sqlite-wal",
	"session-events.sqlite-shm",
	"task-scheduler.json",
];

const hasHistory = (dir: string): boolean =>
	existsSync(join(dir, "sessions.json")) ||
	(existsSync(join(dir, "sessions")) &&
		readdirSync(join(dir, "sessions")).length > 0);

/** `mcp.json`: every server either side has; HitchQuill's entry wins a clash. */
function mergeMcp(ours: string, theirs: string): void {
	const read = (path: string) =>
		JSON.parse(readFileSync(path, "utf8")) as {
			mcpServers?: Record<string, unknown>;
		};
	const mine = read(ours);
	const legacy = read(theirs);
	const merged = {
		...mine,
		mcpServers: { ...legacy.mcpServers, ...mine.mcpServers },
	};
	writeFileSync(ours, `${JSON.stringify(merged, null, 2)}\n`);
}

/** `MEMORY.md`: what Tandem remembered, then what HitchQuill already has. */
function mergeMemory(ours: string, theirs: string): void {
	const mine = readFileSync(ours, "utf8");
	const legacy = readFileSync(theirs, "utf8").trim();
	if (!legacy || mine.includes(legacy)) return;
	writeFileSync(ours, mine.trim() ? `${legacy}\n\n${mine}` : `${legacy}\n`);
}

/**
 * Takes what `legacyDir` has into a `dir` that something already started
 * (HitchQuill writes a few files before anyone uses it, and a CLI run or an
 * earlier build may have made the folder): whatever is missing is copied,
 * `mcp.json` and `MEMORY.md` are merged, and Tandem's chat history comes over
 * when HitchQuill has none of its own. A file HitchQuill already has is kept.
 */
function mergeInto(dir: string, legacyDir: string): void {
	const takeHistory = !hasHistory(dir) && hasHistory(legacyDir);
	for (const name of readdirSync(legacyDir)) {
		if (skipped(name)) continue;
		const from = join(legacyDir, name);
		const to = join(dir, name);
		if (HISTORY.includes(name)) {
			if (!takeHistory) continue;
			rmSync(to, { recursive: true, force: true });
			cpSync(from, to, { recursive: true });
			continue;
		}
		if (!existsSync(to)) {
			cpSync(from, to, { recursive: true });
			continue;
		}
		if (statSync(from).isDirectory()) {
			if (statSync(to).isDirectory())
				cpSync(from, to, {
					recursive: true,
					force: false,
					errorOnExist: false,
				});
			continue;
		}
		try {
			if (name === "mcp.json") mergeMcp(to, from);
			else if (name === "MEMORY.md") mergeMemory(to, from);
		} catch {
			// A file that does not parse keeps HitchQuill's copy.
		}
	}
	// A database is only whole with its write-ahead log: drop HitchQuill's
	// leftovers when Tandem's history replaced the database.
	if (takeHistory)
		for (const extra of [
			"session-events.sqlite-wal",
			"session-events.sqlite-shm",
		])
			if (!existsSync(join(legacyDir, extra)))
				rmSync(join(dir, extra), { force: true });
}

/**
 * Copies `legacyDir` into `dir` once, and records that it did with a marker
 * file. When `dir` is missing or empty it is a plain copy; when something
 * already started `dir`, the two are merged (see `mergeInto`). Returns true
 * when it copied. Never throws: a failed copy leaves HitchQuill as it was.
 */
export function migrateLegacyDir(dir: string, legacyDir: string): boolean {
	try {
		if (!existsSync(legacyDir)) return false;
		if (existsSync(join(dir, MARKER))) return false;
		if (existsSync(dir) && readdirSync(dir).length > 0)
			mergeInto(dir, legacyDir);
		else
			cpSync(legacyDir, dir, {
				recursive: true,
				errorOnExist: false,
				force: false,
				filter: (source) =>
					!skipped(source.slice(legacyDir.length + 1).split(sep)[0] ?? ""),
			});
		writeFileSync(
			join(dir, MARKER),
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
