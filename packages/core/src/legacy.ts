import { execFileSync } from "node:child_process";
import {
	constants,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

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
const SKIP = new Set(["trash", "daemon", "locks", "worktrees"]);
/** Rotated audit logs (`audit.jsonl.<n>`): often hundreds of megabytes, only
 * ever read where they are, so they stay in the Tandem folder. */
const skipped = (name: string) =>
	SKIP.has(name) ||
	name === "tmp" ||
	/^audit\.jsonl\.\d+$/.test(name) ||
	/\.(tmp|lock)$/.test(name);

/** A git worktree (Tandem's chat worktrees, often gigabytes each): its
 * `.git` is a file pointing at the repository, which knows it by its path,
 * so a copy would be a broken duplicate. Chats that worked in one keep using
 * it where it is. */
const isCheckout = (path: string): boolean => {
	try {
		return statSync(join(path, ".git")).isFile();
	} catch {
		return false;
	}
};

/** Copies whatever of `from` is missing at `to` (a file or a folder, the
 * same name on both sides), never replacing a file, and leaving git worktrees
 * out. Files are copy-on-write clones where the disk can make them (APFS,
 * Btrfs, XFS), so gigabytes of chat history take no new space until one side
 * changes a file; elsewhere they are ordinary copies. */
function copy(from: string, to: string): void {
	const stat = lstatSync(from);
	if (stat.isDirectory()) {
		if (isCheckout(from)) return;
		mkdirSync(to, { recursive: true });
		const files: string[] = [];
		for (const entry of readdirSync(from, { withFileTypes: true })) {
			const source = join(from, entry.name);
			const target = join(to, entry.name);
			if (entry.isDirectory()) copy(source, target);
			else if (existsSync(target)) continue;
			else if (entry.isFile()) files.push(source);
			else cpSync(source, target, { verbatimSymlinks: true });
		}
		cloneInto(to, files);
	} else if (!existsSync(to)) {
		if (stat.isFile()) cloneInto(dirname(to), [from]);
		else cpSync(from, to, { verbatimSymlinks: true });
	}
}

/** Clones files into `dir` under their own names. Node cannot clone on macOS
 * (libuv has no clonefile there), so macOS uses `cp -c`, many files a call. */
function cloneInto(dir: string, files: string[]): void {
	if (process.platform === "darwin")
		for (let at = 0; at < files.length; at += 200) {
			const chunk = files.slice(at, at + 200);
			try {
				execFileSync("cp", ["-c", "-p", ...chunk, `${dir}/`], {
					stdio: "ignore",
				});
			} catch {
				for (const file of chunk) copyFile(file, dir);
			}
		}
	else for (const file of files) copyFile(file, dir);
}

const copyFile = (file: string, dir: string) => {
	const target = join(dir, basename(file));
	if (!existsSync(target))
		copyFileSync(file, target, constants.COPYFILE_FICLONE);
};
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

/** Bumped when a release learns to bring over something earlier ones left
 * behind: a folder with an older marker is merged again, adding only what is
 * missing. Version 2 brings Tandem's chats into a HitchQuill that already had
 * some of its own (version 1 kept HitchQuill's alone). */
const MARKER_VERSION = 2;

function markerVersion(dir: string): number | undefined {
	const path = join(dir, MARKER);
	if (!existsSync(path)) return undefined;
	try {
		const version = (
			JSON.parse(readFileSync(path, "utf8")) as {
				version?: unknown;
			}
		).version;
		return typeof version === "number" ? version : 1;
	} catch {
		return 1;
	}
}

const readJson = <T>(path: string): T | undefined => {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return undefined;
	}
};

type Manifest = { version?: number; entries?: Record<string, unknown> };

/**
 * Both sides have chats: every Tandem chat HitchQuill lacks is copied, and
 * the chat index lists both (HitchQuill's entry wins a clash). HitchQuill's
 * run database stays: it is only whole with its own write-ahead log, and the
 * chats themselves live in the per-chat files.
 */
function mergeHistory(dir: string, legacyDir: string): void {
	const from = join(legacyDir, "sessions");
	const to = join(dir, "sessions");
	if (existsSync(from) && statSync(from).isDirectory()) {
		const mine = readJson<Manifest>(join(to, "index.json"));
		copy(from, to);
		const legacy = readJson<Manifest>(join(from, "index.json"));
		if (legacy?.entries && mine?.entries)
			writeFileSync(
				join(to, "index.json"),
				`${JSON.stringify(
					{ ...mine, entries: { ...legacy.entries, ...mine.entries } },
					null,
					2,
				)}\n`,
			);
		// Otherwise the index lists only one side: drop it, and the store
		// rebuilds it from the per-chat files.
		else rmSync(join(to, "index.json"), { force: true });
	}
	for (const name of ["sessions.json", "task-scheduler.json"])
		if (existsSync(join(legacyDir, name)) && !existsSync(join(dir, name)))
			copy(join(legacyDir, name), join(dir, name));
}

type ChatFolders = {
	version?: number;
	folders?: { id?: string }[];
	membership?: Record<string, string>;
};

/** `chat-folders.json`: every folder either side has (by id), and where a
 * chat sits; HitchQuill's choice wins for a chat both have placed. */
function mergeChatFolders(ours: string, theirs: string): void {
	const mine = readJson<ChatFolders>(ours);
	const legacy = readJson<ChatFolders>(theirs);
	if (!mine || !legacy || !Array.isArray(mine.folders)) return;
	const known = new Set(mine.folders.map((folder) => folder.id));
	const merged: ChatFolders = {
		...mine,
		folders: [
			...mine.folders,
			...(legacy.folders ?? []).filter((folder) => !known.has(folder.id)),
		],
		membership: { ...legacy.membership, ...mine.membership },
	};
	writeFileSync(ours, `${JSON.stringify(merged, null, 2)}\n`);
}

/**
 * Takes what `legacyDir` has into a `dir` that something already started
 * (HitchQuill writes a few files before anyone uses it, and a CLI run or an
 * earlier build may have made the folder): whatever is missing is copied,
 * `mcp.json` and `MEMORY.md` are merged, and Tandem's chats join HitchQuill's.
 * A file HitchQuill already has is kept. `again` is a later pass over a
 * folder an older release migrated: it only adds what is missing, so a server
 * or memory the person removed since does not come back.
 */
function mergeInto(dir: string, legacyDir: string, again = false): void {
	const takeHistory = !hasHistory(dir) && hasHistory(legacyDir);
	for (const name of readdirSync(legacyDir)) {
		if (skipped(name) || name === MARKER || isCheckout(join(legacyDir, name)))
			continue;
		const from = join(legacyDir, name);
		const to = join(dir, name);
		if (HISTORY.includes(name)) {
			if (!takeHistory) continue;
			rmSync(to, { recursive: true, force: true });
			copy(from, to);
			continue;
		}
		if (!existsSync(to)) {
			copy(from, to);
			continue;
		}
		if (statSync(from).isDirectory()) {
			if (statSync(to).isDirectory()) copy(from, to);
			continue;
		}
		try {
			if (name === "chat-folders.json") mergeChatFolders(to, from);
			else if (again) continue;
			else if (name === "mcp.json") mergeMcp(to, from);
			else if (name === "MEMORY.md") mergeMemory(to, from);
		} catch {
			// A file that does not parse keeps HitchQuill's copy.
		}
	}
	if (!takeHistory) {
		if (hasHistory(legacyDir)) mergeHistory(dir, legacyDir);
		return;
	}
	// A database is only whole with its write-ahead log: drop HitchQuill's
	// leftovers when Tandem's history replaced the database.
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
 * already started `dir`, the two are merged (see `mergeInto`). A marker from
 * an older release means one more merge that only adds what is missing.
 * Returns true when it copied. Never throws: a failed copy leaves HitchQuill
 * as it was.
 */
export function migrateLegacyDir(dir: string, legacyDir: string): boolean {
	try {
		if (!existsSync(legacyDir)) return false;
		const done = markerVersion(dir);
		if (done !== undefined && done >= MARKER_VERSION) return false;
		if (done !== undefined) mergeInto(dir, legacyDir, true);
		else if (existsSync(dir) && readdirSync(dir).length > 0)
			mergeInto(dir, legacyDir);
		else {
			mkdirSync(dir, { recursive: true });
			for (const name of readdirSync(legacyDir))
				if (!skipped(name) && !isCheckout(join(legacyDir, name)))
					copy(join(legacyDir, name), join(dir, name));
		}
		writeFileSync(
			join(dir, MARKER),
			`${JSON.stringify({
				version: MARKER_VERSION,
				from: legacyDir,
				at: new Date().toISOString(),
			})}\n`,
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

/** The business view's own store: `~/HitchQuill/.hitchquill` (its chat
 * folders) from `~/Tandem/.tandem`. The chats' work folders stay where they
 * are, since each chat remembers its own folder. */
export function migrateLegacyBusinessFolder(home: string): boolean {
	return migrateLegacyDir(
		join(home, "HitchQuill", ".hitchquill"),
		join(home, "Tandem", ".tandem"),
	);
}
